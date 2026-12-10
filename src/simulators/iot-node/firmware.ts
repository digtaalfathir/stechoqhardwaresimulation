/**
 * The IoT Node firmware, as pure functions.
 *
 * Each function mirrors one routine of the real firmware so that what a
 * trainee builds against the simulator works unchanged on the hardware:
 *
 *   STM32  Core/Src/main.c            rules, analog, debounce / merge, SD queue, retry
 *   ESP32  ESP32-STM32F411-USART.ino   config.json, JSON telemetry, transports, ACK, LEDs
 *
 * Names in comments (EvalOutputState, parseAck, …) are the firmware's own, so
 * a difference can be traced back to the line it came from.
 */

export const NUM_INPUTS = 11;
export const NUM_INPUTS_TOTAL = 19;
export const NUM_OUTPUTS = 4;
export const NUM_ANALOG = 4;

/** Firmware timing, in milliseconds. STM32 unless marked ESP32. */
export const T = {
  INPUT_CHANGE_TIME_MS: 500, // debounce: a raw input must hold this long
  DI_MERGE_SETTLE_MS: 150,
  DI_MERGE_MAX_HOLD_MS: 3000,
  DELIVERY_TIME_INTERVAL: 900_000, // periodic message, 15 min
  ACK_TIMEOUT_MS: 20_000, // STM32 waits this long for the ACK from the ESP32
  TX_MAX_RETRY: 3, // attempts per round before backing off
  TX_BACKOFF_MIN_MS: 1000,
  TX_BACKOFF_MAX_MS: 60_000,
  SEQ_RESERVE_BLOCK: 32,
  DHT_ERROR_ENABLE_DELAY_MS: 5000,
  ESP_ACK_TIMEOUT_MS: 3000, // ESP32 waits this long for the server's ACK
  ESP_TCP_CONNECT_TIMEOUT_MS: 2000,
  NM_NET_DOWN_GRACE_MS: 30_000, // ERR 3 blinks only after this long without network
  STM_COMM_TIMEOUT_MS: 135_000,
  STM_COMM_CONFIRM_MS: 3000,
  LED_RUN_BLINK_BOOT_MS: 100,
  LED_RUN_BLINK_CLOUD_MS: 1000,
  LED_ERR_BLINK_ON_MS: 150,
  LED_ERR_BLINK_OFF_MS: 150,
  LED_ERR_PATTERN_GAP_MS: 1200,
  RUN_LED_TX_BLINK_COUNT: 3,
  RUN_LED_TX_BLINK_MS: 80,
} as const;

/** 2000-01-01T00:00:00Z — the STM32 RTC counts from here (STM_EPOCH_OFFSET). */
export const STM_EPOCH_OFFSET = 946_684_800;

// --- C helpers ------------------------------------------------------------------

/** atoi(): optional spaces and sign, then digits; anything else stops it; nothing parsed is 0. */
export function atoi(text: string): number {
  const m = /^\s*([+-]?\d+)/.exec(text);
  return m ? Number(m[1]) : 0;
}

const f32 = Math.fround;

// --- rules (STM32 ParseOneRuleString / EvalOutputState) -------------------------

export type Logic = 'OFF' | 'OR' | 'AND' | 'NOT';
export interface Rule {
  logic: Logic;
  /** Input numbers 1..19, in the order written. */
  inputs: number[];
}

const offRule = (): Rule => ({ logic: 'OFF', inputs: [] });

/**
 * Rules_Reset + ParseOneRuleString for every string, in order: an output no
 * string mentions stays OFF, a later string for the same output wins.
 */
export function parseRules(strings: readonly string[]): Rule[] {
  const rules = Array.from({ length: NUM_OUTPUTS }, offRule);
  for (const raw of strings) {
    const s = raw.slice(0, 99); // MAX_RULE_LEN / RULE_STR_MAX_LEN - 1
    if (!s || s[0] !== 'Q') continue;
    const q = atoi(s.slice(1));
    if (q < 1 || q > NUM_OUTPUTS) continue;
    const p = s.indexOf(':');
    if (p < 0) continue;
    const p2 = s.indexOf(':', p + 1);
    if (p2 < 0) continue;
    const logicStr = s.slice(p + 1, p2).slice(0, 7);
    const logic: Logic = logicStr === 'OR' ? 'OR' : logicStr === 'AND' ? 'AND' : logicStr === 'NOT' ? 'NOT' : 'OFF';
    const inputs: number[] = [];
    for (let r = p2 + 1; r < s.length; ) {
      if (s[r] === 'I') {
        const n = atoi(s.slice(r + 1));
        if (n >= 1 && n <= NUM_INPUTS_TOTAL && inputs.length < NUM_INPUTS_TOTAL) inputs.push(n);
        while (r < s.length && s[r] !== ',') r++;
      } else {
        r++;
      }
    }
    rules[q - 1] = { logic, inputs };
  }
  return rules;
}

/** EvalOutputState: OFF or no inputs is 0; NOT looks at the first input only. */
export function evalOutput(rule: Rule, mask: number): 0 | 1 {
  const on = (n: number) => (mask & (1 << (n - 1))) !== 0;
  if (rule.logic === 'OFF' || rule.inputs.length === 0) return 0;
  if (rule.logic === 'NOT') return on(rule.inputs[0]) ? 0 : 1;
  if (rule.logic === 'OR') return rule.inputs.some(on) ? 1 : 0;
  return rule.inputs.every(on) ? 1 : 0;
}

/** ApplyRules: the Q1..Q4 bit mask. */
export function outputMask(rules: readonly Rule[], inputMask: number): number {
  return rules.reduce((q, rule, i) => q | (evalOutput(rule, inputMask) << i), 0);
}

// --- analog and environment -------------------------------------------------------

/** VoltageToPWM_0_255, in float32 like the MCU: 0..3.3 V onto 0..255 above a 15 mV floor. */
export function voltageToPwm(volts: number): number {
  const v = f32(volts);
  const min = f32(0.015);
  const max = f32(3.3);
  if (v <= min) return 0;
  if (v >= max) return 255;
  const scale = f32(f32(v - min) / f32(max - min));
  return Math.trunc(f32(f32(scale * 255) + 0.5));
}

/** m->temp = (int16_t)(g_temp * 10.0f): tenths, truncated toward zero, in float32. */
export function tenths(value: number): number {
  const t = Math.trunc(f32(f32(value) * 10));
  return Math.max(-32768, Math.min(32767, t));
}

/** printf("%.1f", tenths / 10.0f). */
export const oneDecimal = (t: number) => f32(t / 10).toFixed(1);

// --- telemetry (ESP32 handleDataFromSTM / epochToISO8601) --------------------------

/** epochToISO8601: whole seconds, always with Z. */
export function epochToIso8601(epoch: number): string {
  let seconds = Math.max(0, Math.floor(epoch));
  let days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hour = Math.floor(seconds / 3600);
  seconds %= 3600;
  const min = Math.floor(seconds / 60);
  const sec = seconds % 60;
  const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  let year = 1970;
  for (;;) {
    const dy = isLeap(year) ? 366 : 365;
    if (days < dy) break;
    days -= dy;
    year++;
  }
  const mdays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let month = 0;
  for (let i = 0; i < 12; i++) {
    const d = i === 1 && isLeap(year) ? 29 : mdays[i];
    if (days < d) break;
    days -= d;
    month++;
  }
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${p2(month + 1)}-${p2(days + 1)}T${p2(hour)}:${p2(min)}:${p2(sec)}Z`;
}

/**
 * What the RTC holds, as seconds since 1970. The BLE app sets it from a
 * wall-clock string that mktime() reads as UTC, so a node set from a phone
 * carries local time with a Z; `utc` models a node set to real UTC. A failed
 * RTC reads as 2000-01-01 (App_HandleAcquisition).
 */
export function rtcEpoch(nowMs: number, clock: 'local' | 'utc', rtcError: boolean): number {
  if (rtcError) return STM_EPOCH_OFFSET;
  const offsetMs = clock === 'local' ? new Date(nowMs).getTimezoneOffset() * 60_000 : 0;
  return Math.floor((nowMs - offsetMs) / 1000);
}

export interface Measurement {
  epoch: number;
  temp10: number;
  hum10: number;
  digMask: number;
  /** 11, or 19 with the input expansion. */
  digWidth: number;
  an: readonly number[];
  qMask: number;
  seq: number;
}

/** The exact line the ESP32 sends: field order fixed, no spaces. */
export function buildPayload(m: Measurement): string {
  const width = m.digWidth >= 1 && m.digWidth <= NUM_INPUTS_TOTAL ? m.digWidth : NUM_INPUTS;
  const dig = Array.from({ length: width }, (_, i) => (m.digMask >> i) & 1).join(',');
  const q = Array.from({ length: NUM_OUTPUTS }, (_, i) => (m.qMask >> i) & 1).join(',');
  const an = Array.from({ length: NUM_ANALOG }, (_, i) => m.an[i] ?? 0).join(',');
  return (
    `{"timestamp":"${epochToIso8601(m.epoch)}",` +
    `"env":{"temp":${oneDecimal(m.temp10)},"hum":${oneDecimal(m.hum10)}},` +
    `"dig_in":[${dig}],"an_in":[${an}],"q":[${q}],"seq":${m.seq}}`
  );
}

// --- ACK (ESP32 parseAck) --------------------------------------------------------------

/**
 * sscanf(json, "{\"ack_seq\":%lu,\"status\":\"%7[^\"]\"}") == 2, then ack == seq and
 * status == "ok". So ack_seq must come first and status second, with no space
 * before ack_seq; later fields are ignored. The WebSocket path reads up to 15
 * status characters instead of 7.
 */
export function parseAck(text: string, expectSeq: number, statusMax = 7): boolean {
  const m = /^\{"ack_seq":\s*([+-]?\d+),"status":"([^"]+)/.exec(text);
  if (!m) return false;
  const ack = Number(m[1]) >>> 0;
  const status = m[2].slice(0, statusMax);
  return ack === expectSeq && status === 'ok';
}

// --- retry (STM32 TX_Process) -------------------------------------------------------------

/** After a round of TX_MAX_RETRY failed attempts: wait, then double, capped at 60 s. */
export const nextBackoff = (current: number) => Math.min(T.TX_BACKOFF_MAX_MS, current * 2);

/** The waits between failed rounds, from the first: 1, 2, 4 … 60 s. */
export function backoffSequence(rounds: number): number[] {
  const out: number[] = [];
  for (let b: number = T.TX_BACKOFF_MIN_MS; out.length < rounds; b = nextBackoff(b)) out.push(b);
  return out;
}

// --- seq (STM32 Log_RecoverTask / Seq_ReserveIfNeeded) --------------------------------------

/**
 * The next seq at boot: the highest of the reserved block (seq.dat), the
 * largest queued seq + 1 and, with SEQ_USE_RTC_FLOOR, the RTC in minutes since
 * 1970 (only for a sane RTC year, 2020–2199); 1 when all are zero.
 */
export function resolveSeq(reserved: number, maxQueued: number, rtc: number | null): number {
  const fromLog = maxQueued > 0 ? maxQueued + 1 : 0;
  const year = rtc === null ? 0 : new Date(rtc * 1000).getUTCFullYear();
  const floor = rtc !== null && year >= 2020 && year <= 2199 ? Math.floor(rtc / 60) : 0;
  return Math.max(reserved, fromLog, floor) || 1;
}

/** Seq_ReserveIfNeeded: the stored block moves 32 ahead whenever seq reaches it. */
export const reserveFor = (nextSeq: number, reserved: number) =>
  nextSeq < reserved ? reserved : nextSeq + T.SEQ_RESERVE_BLOCK;

// --- config.json (ESP32 loadConfig / applyDefaultConfig) ------------------------------------

export type NetworkMode = 'ethernet' | 'wifi' | 'hybrid' | 'gsm';
export type TransportType = 'tcp' | 'httppost' | 'mqtt' | 'ws';

export interface NodeConfig {
  boxID: number;
  addonType: string;
  mode: string;
  priority: string;
  dhcp: boolean;
  ethernet: { ip: string; subnet: string; gateway: string; dns1: string; dns2: string };
  transport: { type: string; host: string; port: number; path: string; ssl: boolean };
  wifi: { ssid: string; password: string };
  apn: string;
  rules: string[];
}

export type ConfigNote =
  | { code: 'missing' }
  | { code: 'parse-error'; detail: string }
  | { code: 'mode-unknown'; value: string }
  | { code: 'priority-unknown'; value: string }
  | { code: 'transport-unknown'; value: string }
  | { code: 'gsm-no-ws' }
  | { code: 'ws-needs-wifi'; mode: string }
  | { code: 'gsm-needs-addon' }
  | { code: 'ssl-ignored' };

export interface LoadedConfig {
  config: NodeConfig;
  /** The file as the node keeps it: normalised fields written back, everything else as it was. */
  doc: Record<string, unknown>;
  /** False when the file is missing or unreadable and the built-in defaults run (rules are not sent). */
  fromFile: boolean;
  notes: ConfigNote[];
}

/** applyDefaultConfig: what runs without a readable config.json. */
export function defaultConfig(): NodeConfig {
  return {
    boxID: 0,
    addonType: 'none',
    mode: 'ethernet',
    priority: 'ethernet',
    dhcp: true,
    ethernet: { ip: '', subnet: '', gateway: '', dns1: '', dns2: '' },
    transport: { type: 'tcp', host: '', port: 8080, path: '/', ssl: false },
    wifi: { ssid: '', password: '' },
    apn: '',
    rules: [],
  };
}

/** The example from the training material; the file a new node starts with. */
export const SAMPLE_CONFIG = {
  device: { boxID: 1 },
  addon: { type: 'none' },
  network: { mode: 'ethernet', priority: 'ethernet' },
  ethernet: { dhcp: true, ip: '', subnet: '', gateway: '', dns1: '', dns2: '' },
  transport: { type: 'mqtt', host: '127.0.0.1', port: 1883, path: 'iot/1/data', ssl: false },
  wifi: { ssid: '', password: '' },
  gsm: { apn: '' },
  rules: ['Q1:OR:I1,I2', 'Q2:AND:I3,I4', 'Q3:OFF:', 'Q4:OFF:'],
};

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase(); // strcasecmp

/**
 * loadConfig: each field read ArduinoJson-style (`doc[..] | default`, so a
 * value of the wrong type falls back), then normalised in the firmware's
 * order, each fix noted and written back into the file.
 */
export function loadConfig(text: string | null): LoadedConfig {
  if (text === null || text.trim() === '') {
    return { config: defaultConfig(), doc: {}, fromFile: false, notes: [{ code: 'missing' }] };
  }
  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    doc = parsed as Record<string, unknown>;
  } catch (error) {
    return {
      config: defaultConfig(),
      doc: {},
      fromFile: false,
      notes: [{ code: 'parse-error', detail: error instanceof Error ? error.message : String(error) }],
    };
  }

  const at = (section: string, key: string): unknown => {
    const s = doc[section];
    return s && typeof s === 'object' && !Array.isArray(s) ? (s as Record<string, unknown>)[key] : undefined;
  };
  const str = (section: string, key: string, d: string) => {
    const v = at(section, key);
    return typeof v === 'string' ? v : d;
  };
  const int = (section: string, key: string, d: number, bits: 16) => {
    const v = at(section, key);
    return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) & (2 ** bits - 1) : d;
  };
  const bool = (section: string, key: string, d: boolean) => {
    const v = at(section, key);
    return typeof v === 'boolean' ? v : d;
  };

  const rules = Array.isArray(doc.rules) ? (doc.rules as unknown[]).filter((r): r is string => typeof r === 'string').slice(0, 10) : [];
  const config: NodeConfig = {
    boxID: int('device', 'boxID', 0, 16),
    mode: str('network', 'mode', 'wifi'),
    priority: str('network', 'priority', 'wifi'),
    transport: {
      type: str('transport', 'type', 'tcp'),
      host: str('transport', 'host', ''),
      port: int('transport', 'port', 8080, 16),
      path: str('transport', 'path', '/'),
      ssl: bool('transport', 'ssl', false),
    },
    wifi: { ssid: str('wifi', 'ssid', '').trim(), password: str('wifi', 'password', '').trim() },
    dhcp: bool('ethernet', 'dhcp', true),
    ethernet: {
      ip: str('ethernet', 'ip', ''),
      subnet: str('ethernet', 'subnet', ''),
      gateway: str('ethernet', 'gateway', ''),
      dns1: str('ethernet', 'dns1', ''),
      dns2: str('ethernet', 'dns2', ''),
    },
    apn: str('gsm', 'apn', ''),
    addonType: str('addon', 'type', 'none'),
    rules,
  };

  const notes: ConfigNote[] = [];
  const isMode = (m: string) => eq(config.mode, m);
  if (!['wifi', 'ethernet', 'hybrid', 'gsm'].some(isMode)) {
    notes.push({ code: 'mode-unknown', value: config.mode });
    config.mode = 'ethernet';
  }
  if (!eq(config.priority, 'wifi') && !eq(config.priority, 'ethernet')) {
    notes.push({ code: 'priority-unknown', value: config.priority });
    config.priority = 'ethernet';
  }
  if (!['tcp', 'httppost', 'ws', 'mqtt'].some((t) => eq(config.transport.type, t))) {
    notes.push({ code: 'transport-unknown', value: config.transport.type });
    config.transport.type = 'tcp';
  }
  if (isMode('gsm') && eq(config.transport.type, 'ws')) {
    notes.push({ code: 'gsm-no-ws' });
    config.transport.type = 'tcp';
  }
  if (eq(config.transport.type, 'ws') && !isMode('wifi')) {
    notes.push({ code: 'ws-needs-wifi', mode: config.mode });
    config.transport.type = 'tcp';
  }
  if (isMode('gsm') && !eq(config.addonType, 'gsm')) {
    notes.push({ code: 'gsm-needs-addon' });
    config.mode = 'wifi';
  }
  if (config.transport.ssl) notes.push({ code: 'ssl-ignored' });

  // cfgFixed: the node rewrites these three into its own file, so the app shows what runs.
  const fixed = notes.some((n) => n.code !== 'ssl-ignored');
  if (fixed) {
    const section = (name: string) => {
      const s = doc[name];
      return (doc[name] = s && typeof s === 'object' && !Array.isArray(s) ? { ...(s as object) } : {}) as Record<string, unknown>;
    };
    section('network').mode = config.mode;
    section('network').priority = config.priority;
    section('transport').type = config.transport.type;
  }
  return { config, doc, fromFile: true, notes };
}

// --- network (ESP32 nmApplyActive) ------------------------------------------------------------

export type NetIf = 'eth' | 'wifi' | 'gsm' | null;

export interface Links {
  /** The LAN cable is plugged in and the switch answers. */
  lan: boolean;
  /** The access point is in range. Without an SSID in config.json the node never joins. */
  wifi: boolean;
  /** The GSM add-on has a signal. */
  gsm: boolean;
}

/** Which interface carries traffic: the mode's own, or in hybrid the priority one while it is up. */
export function activeInterface(cfg: NodeConfig, links: Links): NetIf {
  const ethOk = links.lan;
  const wifiOk = links.wifi && cfg.wifi.ssid !== '';
  const mode = cfg.mode.toLowerCase();
  if (mode === 'gsm') return eq(cfg.addonType, 'gsm') && links.gsm ? 'gsm' : null;
  if (mode === 'ethernet') return ethOk ? 'eth' : null;
  if (mode === 'wifi') return wifiOk ? 'wifi' : null;
  if (eq(cfg.priority, 'wifi')) return wifiOk ? 'wifi' : ethOk ? 'eth' : null;
  return ethOk ? 'eth' : wifiOk ? 'wifi' : null;
}

/** sendByTransport: WebSocket only rides a Wi-Fi node that is on Wi-Fi. */
export const transportUsable = (cfg: NodeConfig, active: NetIf) =>
  !eq(cfg.transport.type, 'ws') || (eq(cfg.mode, 'wifi') && active === 'wifi');
