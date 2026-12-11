import { Simulator } from '../core/simulator';
import type { ActionDef, ConfigField, SimulatorMeta, StateRow, TransportFrame } from '../core/types';
import {
  NUM_ANALOG,
  NUM_INPUTS,
  NUM_INPUTS_TOTAL,
  SAMPLE_CONFIG,
  T,
  activeInterface,
  buildPayload,
  loadConfig,
  nextBackoff,
  outputMask,
  parseAck,
  parseRules,
  reserveFor,
  resolveSeq,
  rtcEpoch,
  tenths,
  transportUsable,
  voltageToPwm,
  type ConfigNote,
  type Links,
  type LoadedConfig,
  type NetIf,
  type Rule,
} from './firmware';

// --- outside world: storage (the SD card and LittleFS) and the bridge ----------------

/** Key-value storage standing in for the SD card (log.json, seq.dat) and LittleFS (config.json). */
export interface Store {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export const browserStore: Store = {
  get: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* private window or full: the node runs, it just forgets on reload */
    }
  },
};

export const memoryStore = (): Store => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

const KEY = { config: 'shs.iot.config', seq: 'shs.iot.seq', queue: 'shs.iot.queue' };

export interface SendRequest {
  transport: { type: string; host: string; port: number; path: string };
  boxID: number;
  seq: number;
  json: string;
  ackTimeoutMs: number;
}

/** What the bridge did with one message: the replies it saw, and whether bytes left the machine. */
export interface SendResult {
  /** The payload was written to a socket (the RUN LED blinks three times). */
  written: boolean;
  /** Every reply line or message seen while waiting, in order. */
  responses: string[];
  /** Connection refused, DNS, timeout … ; empty when the exchange itself worked. */
  error: string;
  /** What went on the wire, for the communication log. */
  wire: string;
  elapsedMs: number;
}

export interface Bridge {
  send(url: string, req: SendRequest): Promise<SendResult>;
  health(url: string): Promise<boolean>;
}

export const httpBridge: Bridge = {
  async send(url, req) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.ackTimeoutMs + 8000);
    try {
      const res = await fetch(`${url}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        signal: controller.signal,
      });
      const body = (await res.json()) as Partial<SendResult> & { error?: string };
      if (!res.ok) return { written: false, responses: [], error: body.error ?? `bridge answered ${res.status}`, wire: '', elapsedMs: 0 };
      return { written: !!body.written, responses: body.responses ?? [], error: body.error ?? '', wire: body.wire ?? '', elapsedMs: body.elapsedMs ?? 0 };
    } catch (error) {
      return { written: false, responses: [], error: `bridge unreachable: ${error instanceof Error ? error.message : String(error)}`, wire: '', elapsedMs: 0 };
    } finally {
      clearTimeout(timer);
    }
  },
  async health(url) {
    try {
      const res = await fetch(`${url}/health`, { cache: 'no-store' });
      return res.ok;
    } catch {
      return false;
    }
  },
};

// --- the node ----------------------------------------------------------------------------

/** What is wired to an input terminal. Push buttons are momentary; the rest latch. */
export type FieldDevice = 'none' | 'button' | 'switch' | 'prox' | 'eye' | 'limit' | 'sel' | 'estop';

export type AnalogMode = 'const' | 'sine' | 'triangle' | 'noise' | 'step' | 'drift';
export interface AnalogChannel {
  mode: AnalogMode;
  /** Volts. */
  base: number;
  /** Volts: swing, noise span, step height, or drift per period. */
  amp: number;
  /** Seconds: wave period, time before the step, or drift period. */
  period: number;
}

export type Fault = 'noAck' | 'dht' | 'ads' | 'sd' | 'rtc' | 'expansion' | 'stm' | 'gsm';

export interface QueueItem {
  seq: number;
  json: string;
  /** Why it was measured. */
  cause: 'input' | 'periodic' | 'manual';
  at: string;
  /** Kept in RAM only: the SD card failed when it was logged. */
  ram?: boolean;
}

export type Outcome = 'ok' | 'no-ack' | 'error' | 'no-network' | 'no-stm' | 'bridge-down';

export interface LogEntry {
  id: number;
  seq: number;
  transport: string;
  sentAt: string;
  ackAt: string | null;
  outcome: Outcome;
  detail: string;
  payload: string;
  response: string;
  attempt: number;
}

interface Tx {
  phase: 'idle' | 'wait';
  seq: number;
  /** Attempt within the round, 0-based (TX_MAX_RETRY per round). */
  retry: number;
  /** Firmware clock time the STM32 gives up waiting. */
  deadline: number;
  /** The job is with the ESP32 but not sent yet (no network): it goes out when the link is back. */
  espPending: boolean;
  inFlight: boolean;
  logId: number;
}

export interface IotState {
  /** Physical level of each input terminal, I1..I19. */
  raw: boolean[];
  wiring: FieldDevice[];
  /** Debounced native inputs, the merge candidate and the published snapshot (STM32 DI_*). */
  stableMask: number;
  lastRawMask: number;
  lastChangeMs: number;
  candidate: number;
  candidateW: number;
  changedAt: number;
  dirty: boolean;
  holdStart: number;
  published: number;
  publishedW: number;
  primed: boolean;
  qMask: number;

  analog: AnalogChannel[];
  temp: number;
  hum: number;
  /** What the DHT last read well — sent while it fails. */
  dhtTemp: number;
  dhtHum: number;

  links: Links;
  faults: Record<Fault, boolean>;
  /** 1 = hardware timing, 60 = sped up for practice. */
  timeScale: number;
  /** Firmware clock (ms) — runs timeScale times faster than the wall clock. */
  ft: number;
  lastLogFt: number;
  bootUntil: number;
  bootedAtFt: number;
  netDownSinceFt: number | null;
  stmLostSinceFt: number | null;

  queue: QueueItem[];
  nextSeq: number;
  seqReserved: number;
  lastAckedSeq: number;
  backoffMs: number;
  nextAttemptFt: number;
  tx: Tx;
  /** Bumped whenever a payload is written to a socket: the UI plays the 3-blink RUN overlay. */
  txBlink: number;
  log: LogEntry[];

  configText: string;
  loaded: LoadedConfig;
  rules: Rule[];
  bridge: 'unknown' | 'up' | 'down';
}

const now = () => Date.now();
const iso = () => new Date().toISOString();
const DEVICE_LABEL: Record<FieldDevice, string> = {
  none: '—',
  button: 'Push button',
  switch: 'Door switch',
  prox: 'Proximity sensor',
  eye: 'Photo-eye',
  limit: 'Limit switch',
  sel: 'Selector',
  estop: 'E-stop',
};
export const fieldDeviceLabel = (d: FieldDevice) => DEVICE_LABEL[d];
export const FIELD_DEVICES = Object.keys(DEVICE_LABEL) as FieldDevice[];

/** A mixed field out of the box: one push button, the rest sensors and switches. I12–I19 need the input expansion. */
const DEFAULT_WIRING: FieldDevice[] = [
  'button', 'prox', 'eye', 'limit', 'switch', 'sel', 'estop', 'prox', 'eye', 'limit', 'switch',
  'prox', 'eye', 'limit', 'switch', 'prox', 'eye', 'limit', 'switch',
];

const defaultAnalog = (): AnalogChannel[] => [
  { mode: 'const', base: 1.65, amp: 0.5, period: 20 },
  { mode: 'sine', base: 1.65, amp: 1.2, period: 30 },
  { mode: 'noise', base: 0.8, amp: 0.1, period: 10 },
  { mode: 'const', base: 0, amp: 0.5, period: 60 },
];

/**
 * IoT Node — ESP32 + STM32F411 + W5500, as the firmware behaves.
 *
 * It is a client: every measurement is logged with a seq, kept until the
 * server's ACK comes back, and pushed over TCP, HTTP POST, MQTT or WebSocket
 * through the local bridge (public/iot-node-bridge.mjs). Outputs follow the
 * rules in config.json only.
 */
export class IotNodeSimulator extends Simulator<IotState> {
  readonly meta: SimulatorMeta = {
    id: 'iot-node',
    name: 'IoT Node',
    category: 'Factory Devices',
    icon: 'broadcast',
    tagline: 'ESP32 + STM32 + W5500 node that pushes JSON telemetry and waits for the ACK, as its firmware does.',
    description:
      'The IoT Node from the training kit, behaving like its firmware: a push button, proximity sensors, photo-eyes, limit switches, a door switch, a selector and an e-stop on I1–I11 (I12–I19 with the input expansion), outputs Q1–Q4 driven only by the rules in config.json, four analog inputs and a DHT22. Each measurement gets a seq, is queued like the SD-card log and sent over TCP, HTTP POST, MQTT or WebSocket through a local bridge until the server ACKs it, with the firmware’s retries and back-off. config.json imports and exports exactly as on the hardware, and network loss, a silent server or a failing module can be injected.',
    protocols: ['TCP', 'HTTP POST', 'MQTT', 'WebSocket'],
  };

  readonly configFields: ConfigField[] = [
    {
      key: 'bridgeUrl',
      label: 'Bridge URL',
      type: 'text',
      default: 'http://127.0.0.1:8202',
      mono: true,
      hint: 'Start it with node iot-node-bridge.mjs (or npm run iot-node-bridge in the repo)',
    },
    {
      key: 'rtcClock',
      label: 'RTC clock',
      type: 'select',
      default: 'local',
      options: ['local', 'utc'],
      optionLabels: { local: 'Local time (set from the BLE app)', utc: 'UTC' },
      hint: 'The BLE app sets the RTC from the phone’s clock, read as UTC — so the node sends local time with a Z',
    },
  ];

  readonly actions: ActionDef[] = [
    { id: 'send-now', label: 'Send now', tone: 'primary', hint: 'Measure and queue a message now (practice aid)' },
    { id: 'power-cycle', label: 'Power cycle', hint: 'Restart the STM32 and the ESP32; the queue survives on the SD card' },
    { id: 'clear-queue', label: 'Format SD', tone: 'danger', hint: 'Empty the queue and forget seq.dat' },
    { id: 'reset', label: 'Reset view', tone: 'danger', hint: 'Clear the inputs, faults and log; config.json and the SD queue stay' },
  ];

  store: Store = browserStore;
  bridge: Bridge = httpBridge;
  /** Wall clock; tests drive their own. */
  clock: () => number = now;

  private ticker: ReturnType<typeof setInterval> | null = null;
  private healthTicker: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;
  private logSeq = 0;

  protected initialState(): IotState {
    const text = this.store?.get(KEY.config) ?? JSON.stringify(SAMPLE_CONFIG, null, 2);
    const loaded = loadConfig(text);
    const t = this.clock?.() ?? now();
    return {
      raw: Array(NUM_INPUTS_TOTAL).fill(false),
      wiring: [...DEFAULT_WIRING],
      stableMask: 0,
      lastRawMask: 0,
      lastChangeMs: t,
      candidate: 0,
      candidateW: NUM_INPUTS,
      changedAt: t,
      dirty: false,
      holdStart: t,
      published: 0,
      publishedW: NUM_INPUTS,
      primed: false,
      qMask: 0,
      analog: defaultAnalog(),
      temp: 29.5,
      hum: 61.2,
      dhtTemp: 29.5,
      dhtHum: 61.2,
      links: { lan: true, wifi: true, gsm: true },
      faults: { noAck: false, dht: false, ads: false, sd: false, rtc: false, expansion: false, stm: false, gsm: false },
      timeScale: 1,
      ft: 0,
      lastLogFt: 0,
      bootUntil: t + 2500,
      bootedAtFt: 0,
      netDownSinceFt: null,
      stmLostSinceFt: null,
      queue: [],
      nextSeq: 1,
      seqReserved: 0,
      lastAckedSeq: 0,
      backoffMs: T.TX_BACKOFF_MIN_MS,
      nextAttemptFt: 0,
      tx: { phase: 'idle', seq: 0, retry: 0, deadline: 0, espPending: false, inFlight: false, logId: 0 },
      txBlink: 0,
      log: [],
      configText: text,
      loaded,
      rules: loaded.fromFile ? parseRules(loaded.config.rules) : parseRules([]),
      bridge: 'unknown',
    };
  }

  // --- lifecycle ----------------------------------------------------------------------------

  /** Opening the workspace powers the node: recover the SD queue and seq, then run. */
  protected onConfigApplied() {
    if (this.ticker) return;
    this.powerOn();
  }

  private powerOn() {
    const t = this.clock();
    const queue = this.readQueue();
    const reserved = Number(this.store.get(KEY.seq)) || 0;
    const maxQueued = queue.reduce((m, q) => Math.max(m, q.seq), 0);
    const rtc = this.state.faults.rtc ? null : rtcEpoch(t, this.rtcClock(), false);
    const nextSeq = resolveSeq(reserved, maxQueued, rtc);
    const seqReserved = reserveFor(nextSeq, 0);
    this.store.set(KEY.seq, String(seqReserved));
    this.setState({
      queue,
      nextSeq,
      seqReserved,
      bootUntil: t + 2500,
      bootedAtFt: this.state.ft,
      primed: false,
      dirty: false,
      changedAt: t,
      lastChangeMs: t,
      lastLogFt: this.state.ft,
      tx: { ...this.state.tx, phase: 'idle', retry: 0, espPending: false, inFlight: false },
      nextAttemptFt: this.state.ft,
      backoffMs: T.TX_BACKOFF_MIN_MS,
    });
    this.emit('BOOT', { next_seq: nextSeq, queued: queue.length, reserved: seqReserved }, {
      tone: 'neutral',
      summary: `Boot · next seq ${nextSeq} · ${queue.length} queued on the SD card`,
    });
    this.lastTickAt = t;
    this.ticker = this.every(50, () => this.tick(this.clock()));
    this.healthTicker = this.every(2000, () => void this.checkBridge());
    void this.checkBridge();
  }

  /** Stop the clocks (tests, leaving the page). The node's state stays. */
  halt() {
    this.stop(this.ticker);
    this.stop(this.healthTicker);
    this.ticker = null;
    this.healthTicker = null;
  }

  private rtcClock(): 'local' | 'utc' {
    return this.cfg('rtcClock') === 'utc' ? 'utc' : 'local';
  }

  private bridgeUrl() {
    return (this.cfg('bridgeUrl') || 'http://127.0.0.1:8202').replace(/\/+$/, '');
  }

  private async checkBridge() {
    const up = await this.bridge.health(this.bridgeUrl());
    const next = up ? 'up' : 'down';
    if (next !== this.state.bridge) this.setState({ bridge: next });
  }

  // --- the field --------------------------------------------------------------------------------

  /** A terminal's physical level (a button while held, a sensor while active). */
  setInput(index: number, on: boolean) {
    if (index < 0 || index >= NUM_INPUTS_TOTAL || this.state.raw[index] === on) return;
    const raw = [...this.state.raw];
    raw[index] = on;
    this.setState({ raw });
  }

  setWiring(index: number, device: FieldDevice) {
    const wiring = [...this.state.wiring];
    wiring[index] = device;
    const raw = [...this.state.raw];
    if (device === 'none') raw[index] = false;
    this.setState({ wiring, raw });
  }

  setAnalog(index: number, patch: Partial<AnalogChannel>) {
    const analog = this.state.analog.map((c, i) => (i === index ? { ...c, ...patch } : c));
    this.setState({ analog });
    this.analogT0[index] = this.clock();
  }

  setEnv(temp: number, hum: number) {
    const patch: Partial<IotState> = { temp, hum };
    if (!this.state.faults.dht) Object.assign(patch, { dhtTemp: temp, dhtHum: hum });
    this.setState(patch);
  }

  setLink(link: keyof Links, on: boolean) {
    this.setState({ links: { ...this.state.links, [link]: on } });
    this.emit(on ? 'LINK_UP' : 'LINK_DOWN', { link }, { tone: on ? 'ok' : 'warn', summary: `${link.toUpperCase()} ${on ? 'connected' : 'disconnected'}` });
  }

  setFault(fault: Fault, on: boolean) {
    const patch: Partial<IotState> = { faults: { ...this.state.faults, [fault]: on } };
    if (fault === 'stm') patch.stmLostSinceFt = on ? this.state.ft : null;
    if (fault === 'dht' && !on) Object.assign(patch, { dhtTemp: this.state.temp, dhtHum: this.state.hum });
    this.setState(patch);
    this.emit(on ? 'FAULT_ON' : 'FAULT_OFF', { fault }, { tone: on ? 'warn' : 'neutral', summary: `${fault} ${on ? 'injected' : 'cleared'}` });
  }

  setTimeScale(scale: number) {
    this.setState({ timeScale: scale === 60 ? 60 : 1 });
  }

  // --- config.json (the BLE app) ---------------------------------------------------------------

  /** Save a config.json as the BLE app does: stored, normalised, the ESP32 restarts and resends the rules. */
  saveConfig(text: string): LoadedConfig {
    const loaded = loadConfig(text);
    const stored = loaded.fromFile && loaded.notes.some((n) => n.code !== 'ssl-ignored') ? JSON.stringify(loaded.doc, null, 2) : text;
    this.store.set(KEY.config, stored);
    const t = this.clock();
    this.setState({
      configText: stored,
      loaded,
      rules: loaded.fromFile ? parseRules(loaded.config.rules) : parseRules([]),
      bootUntil: t + 2500,
    });
    this.applyRules();
    this.emit('CONFIG_SAVED', { config: loaded.doc, notes: loaded.notes }, {
      tone: loaded.notes.some((n) => n.code !== 'ssl-ignored') ? 'warn' : 'ok',
      summary: loaded.fromFile
        ? `config.json saved — ESP32 restarts${loaded.notes.length ? ` · ${loaded.notes.length} note(s)` : ''}`
        : 'config.json unreadable — built-in defaults, no rules',
    });
    return loaded;
  }

  /** The file to export: exactly what the node keeps, normalised fields included. */
  exportConfig(): string {
    return this.state.configText;
  }

  // --- the firmware loop -----------------------------------------------------------------------

  private analogT0: number[] = Array(NUM_ANALOG).fill(now());

  /** Advance both clocks and run one pass of the firmware loop. */
  tick(t: number) {
    const dt = Math.max(0, Math.min(1000, t - this.lastTickAt));
    this.lastTickAt = t;
    const s = this.state;
    const ft = s.ft + dt * s.timeScale;
    const patch: Partial<IotState> = { ft };
    this.state = { ...s, ...patch };

    this.sampleInputs(t);
    this.mergeInputs(t);
    this.acquire(t);
    this.networkWatch();
    this.transmit();
    // The loop runs every 50 ms; the view only needs ~5 frames a second (inputs re-render at once).
    if (++this.tickCount % 4 === 0) this.notify();
  }

  private tickCount = 0;

  /** STM32 App_BackgroundSensors: raw native inputs, debounced 500 ms. */
  private sampleInputs(t: number) {
    const s = this.state;
    let raw = 0;
    for (let i = 0; i < NUM_INPUTS; i++) if (s.raw[i] && s.wiring[i] !== 'none') raw |= 1 << i;
    const patch: Partial<IotState> = {};
    let lastChangeMs = s.lastChangeMs;
    if (raw !== s.lastRawMask) {
      patch.lastRawMask = raw;
      patch.lastChangeMs = lastChangeMs = t;
    }
    if (raw !== s.stableMask && t - lastChangeMs >= T.INPUT_CHANGE_TIME_MS) patch.stableMask = raw;
    this.state = { ...s, ...patch };
  }

  private expansionActive() {
    return this.state.loaded.config.addonType.toLowerCase() === 'ekspansi_input' && !this.state.faults.expansion;
  }

  /** DI_MergeUpdate + DI_MergeTask: settle 150 ms (at most 3 s), then one snapshot → one message. */
  private mergeInputs(t: number) {
    const s = this.state;
    const exp = this.expansionActive();
    let expMask = 0;
    if (exp) for (let i = NUM_INPUTS; i < NUM_INPUTS_TOTAL; i++) if (s.raw[i] && s.wiring[i] !== 'none') expMask |= 1 << i;
    const combined = s.stableMask | expMask;
    const width = exp ? NUM_INPUTS_TOTAL : NUM_INPUTS;
    const patch: Partial<IotState> = {};
    let { changedAt, dirty, holdStart } = s;
    if (combined !== s.candidate || width !== s.candidateW) {
      Object.assign(patch, { candidate: combined, candidateW: width, changedAt: (changedAt = t) });
      if (!dirty) Object.assign(patch, { dirty: (dirty = true), holdStart: (holdStart = t) });
    }
    const cand = patch.candidate ?? s.candidate;
    const candW = patch.candidateW ?? s.candidateW;
    let published = s.published;
    if (!s.primed) {
      if (t - changedAt >= T.DI_MERGE_SETTLE_MS) Object.assign(patch, { published: (published = cand), publishedW: candW, dirty: false, primed: true });
    } else if (dirty) {
      if (cand === s.published && candW === s.publishedW) {
        patch.dirty = false;
      } else if (t - changedAt >= T.DI_MERGE_SETTLE_MS || t - holdStart >= T.DI_MERGE_MAX_HOLD_MS) {
        Object.assign(patch, { published: (published = cand), publishedW: candW, dirty: false });
        this.pendingTrigger = true;
      }
    }
    this.state = { ...s, ...patch };
    if (published !== s.published || !s.primed) this.applyRules();
  }

  private pendingTrigger = false;
  private pendingManual = false;

  private applyRules() {
    const qMask = outputMask(this.state.rules, this.state.published);
    if (qMask !== this.state.qMask) this.state = { ...this.state, qMask };
  }

  private volts(i: number, t: number): number {
    const c = this.state.analog[i];
    const sec = (t - (this.analogT0[i] ?? t)) / 1000;
    const period = Math.max(0.1, c.period);
    let v = c.base;
    if (c.mode === 'sine') v = c.base + c.amp * Math.sin((2 * Math.PI * sec) / period);
    else if (c.mode === 'triangle') v = c.base + c.amp * (1 - 4 * Math.abs(((sec / period) % 1) - 0.5));
    else if (c.mode === 'noise') v = c.base + (Math.random() * 2 - 1) * c.amp;
    else if (c.mode === 'step') v = sec >= period ? c.base + c.amp : c.base;
    else if (c.mode === 'drift') v = c.base + (c.amp * sec) / period;
    return Math.max(0, Math.min(4.096, v));
  }

  /** The analog inputs as the ADS1115 would report them right now (0 while it fails). */
  analogNow(t = this.clock()): { volts: number; pwm: number }[] {
    return this.state.analog.map((_, i) => {
      const volts = Math.min(3.3, this.volts(i, t));
      return { volts, pwm: this.state.faults.ads ? 0 : voltageToPwm(volts) };
    });
  }

  /** App_HandleAcquisition: an input snapshot, the 15-minute timer, or Send now. */
  private acquire(t: number) {
    const s = this.state;
    let cause: QueueItem['cause'] | null = null;
    if (this.pendingTrigger) cause = 'input';
    else if (this.pendingManual) cause = 'manual';
    else if (s.ft - s.lastLogFt >= T.DELIVERY_TIME_INTERVAL && s.primed && !s.dirty) cause = 'periodic';
    this.pendingTrigger = false;
    this.pendingManual = false;
    if (!cause) return;

    const dht = s.faults.dht && s.ft - s.bootedAtFt >= T.DHT_ERROR_ENABLE_DELAY_MS;
    const json = buildPayload({
      epoch: rtcEpoch(t, this.rtcClock(), s.faults.rtc),
      temp10: tenths(dht ? s.dhtTemp : s.temp),
      hum10: tenths(dht ? s.dhtHum : s.hum),
      digMask: s.published,
      digWidth: s.publishedW,
      an: this.analogNow(t).map((a) => a.pwm),
      qMask: s.qMask,
      seq: s.nextSeq,
    });
    const item: QueueItem = { seq: s.nextSeq, json, cause, at: iso(), ...(s.faults.sd ? { ram: true } : {}) };
    const queue = [...s.queue, item];
    const nextSeq = s.nextSeq + 1;
    const seqReserved = reserveFor(nextSeq, s.seqReserved);
    if (!s.faults.sd) {
      if (seqReserved !== s.seqReserved) this.store.set(KEY.seq, String(seqReserved));
    }
    this.state = { ...this.state, queue, nextSeq, seqReserved, lastLogFt: s.ft };
    this.saveQueue();
    this.emit('MEASUREMENT', { seq: item.seq, cause, payload: JSON.parse(json) }, {
      tone: 'active',
      summary: `seq ${item.seq} logged (${cause}) · ${queue.length} in queue`,
    });
  }

  private readQueue(): QueueItem[] {
    try {
      const q = JSON.parse(this.store.get(KEY.queue) ?? '[]') as QueueItem[];
      return Array.isArray(q) ? q.filter((x) => typeof x?.seq === 'number' && typeof x?.json === 'string') : [];
    } catch {
      return [];
    }
  }

  /** log.json: what is on the SD card. Items logged while the card failed live in RAM only. */
  private saveQueue() {
    if (this.state.faults.sd) return;
    this.store.set(KEY.queue, JSON.stringify(this.state.queue.filter((q) => !q.ram)));
  }

  /** The interface carrying traffic, or null; none while the ESP32 boots. */
  activeIf(): NetIf {
    if (this.clock() < this.state.bootUntil) return null;
    return activeInterface(this.state.loaded.config, this.state.links);
  }

  private networkWatch() {
    const s = this.state;
    const down = this.activeIf() === null && this.clock() >= s.bootUntil;
    const since = down ? (s.netDownSinceFt ?? s.ft) : null;
    if (since !== s.netDownSinceFt) this.state = { ...s, netDownSinceFt: since };
  }

  /** STM32 TX_Process, with the ESP32 forwarding to the server in between. */
  private transmit() {
    const s = this.state;
    const tx = s.tx;
    if (tx.phase === 'idle') {
      if (!s.queue.length || s.ft < s.nextAttemptFt) return;
      this.startAttempt(s.queue[0].seq, 0);
      return;
    }
    // Waiting: the ESP32 sends a job it was holding as soon as the link is back.
    if (tx.espPending && !tx.inFlight && this.canForward()) {
      void this.forward(tx.seq, tx.logId);
      return;
    }
    if (tx.inFlight || s.ft < tx.deadline) return;
    this.finishAttempt(false);
  }

  private canForward() {
    const active = this.activeIf();
    return !this.state.faults.stm && active !== null && transportUsable(this.state.loaded.config, active);
  }

  private startAttempt(seq: number, retry: number) {
    const s = this.state;
    const logId = ++this.logSeq;
    const entry: LogEntry = {
      id: logId,
      seq,
      transport: s.loaded.config.transport.type.toLowerCase(),
      sentAt: iso(),
      ackAt: null,
      outcome: s.faults.stm ? 'no-stm' : 'no-network',
      detail: s.faults.stm ? 'STM32 → ESP32 link down: nothing reached the ESP32' : 'waiting for the network',
      payload: s.queue.find((q) => q.seq === seq)?.json ?? '',
      response: '',
      attempt: retry + 1,
    };
    this.state = {
      ...s,
      tx: { phase: 'wait', seq, retry, deadline: s.ft + T.ACK_TIMEOUT_MS, espPending: !s.faults.stm, inFlight: false, logId },
      log: [entry, ...s.log].slice(0, 200),
    };
    if (this.canForward()) void this.forward(seq, logId);
  }

  private async forward(seq: number, logId: number) {
    const s = this.state;
    const item = s.queue.find((q) => q.seq === seq);
    if (!item) return;
    const cfg = s.loaded.config;
    const transport = cfg.transport.type.toLowerCase();
    this.state = { ...s, tx: { ...s.tx, espPending: false, inFlight: true } };
    this.updateLog(logId, { outcome: 'error', detail: 'sending…' });

    const result = await this.bridge.send(this.bridgeUrl(), {
      transport: { type: transport, host: cfg.transport.host, port: cfg.transport.port, path: cfg.transport.path },
      boxID: cfg.boxID,
      seq,
      json: item.json,
      ackTimeoutMs: T.ESP_ACK_TIMEOUT_MS,
    });
    if (this.state.tx.logId !== logId) return; // power cycled meanwhile

    const statusMax = transport === 'ws' ? 15 : 7;
    const acked = !this.state.faults.noAck && result.responses.some((r) => parseAck(r, seq, statusMax));
    const bridgeDown = result.error.startsWith('bridge unreachable');
    const frame: TransportFrame = {
      protocol: { tcp: 'TCP', httppost: 'HTTP POST', mqtt: 'MQTT', ws: 'WebSocket' }[transport] ?? transport,
      direction: 'outbound',
      summary: `seq ${seq} → ${cfg.transport.host}:${cfg.transport.port}${transport === 'tcp' ? '' : ` ${cfg.transport.path}`}${acked ? ' · ACK' : ''}`,
      detail: [result.wire || item.json, '', ...(result.responses.length ? ['--- received ---', ...result.responses] : ['--- no reply ---']), result.error ? `\n${result.error}` : '', `elapsed ${result.elapsedMs} ms`].join('\n'),
      live: result.written,
    };
    this.state = { ...this.state, tx: { ...this.state.tx, inFlight: false }, txBlink: this.state.txBlink + (result.written ? 1 : 0) };
    this.updateLog(logId, {
      outcome: acked ? 'ok' : bridgeDown ? 'bridge-down' : this.state.faults.noAck && result.responses.length ? 'no-ack' : result.error ? 'error' : 'no-ack',
      detail: acked
        ? 'ACK ok'
        : this.state.faults.noAck
          ? 'server ACK dropped (fault injected)'
          : result.error || (result.responses.length ? `reply is not an ACK for seq ${seq}` : `no ACK within ${T.ESP_ACK_TIMEOUT_MS / 1000} s`),
      response: result.responses.join('\n'),
      ackAt: acked ? iso() : null,
    });
    this.emit(acked ? 'ACK_OK' : 'SEND_FAILED', { seq, transport, responses: result.responses, error: result.error }, {
      tone: acked ? 'ok' : 'warn',
      summary: acked ? `seq ${seq} ACK over ${transport}` : `seq ${seq} not acknowledged — ${result.error || 'no valid ACK'}`,
      transport: frame,
    });
    if (acked) this.finishAttempt(true);
  }

  private updateLog(id: number, patch: Partial<LogEntry>) {
    this.state = { ...this.state, log: this.state.log.map((e) => (e.id === id ? { ...e, ...patch } : e)) };
    this.notify();
  }

  private finishAttempt(acked: boolean) {
    const s = this.state;
    const tx = s.tx;
    if (acked) {
      const queue = s.queue.filter((q) => q.seq !== tx.seq);
      this.state = {
        ...s,
        queue,
        lastAckedSeq: Math.max(s.lastAckedSeq, tx.seq),
        backoffMs: T.TX_BACKOFF_MIN_MS,
        nextAttemptFt: s.ft,
        tx: { ...tx, phase: 'idle', retry: 0, espPending: false },
      };
      this.saveQueue();
      this.notify();
      return;
    }
    const entry = s.log.find((e) => e.id === tx.logId);
    if (entry && entry.detail === 'waiting for the network') this.updateLog(tx.logId, { detail: 'no network: the ESP32 held it, the STM32 timed out' });
    if (tx.retry + 1 < T.TX_MAX_RETRY) {
      this.startAttempt(tx.seq, tx.retry + 1);
      return;
    }
    this.state = {
      ...this.state,
      nextAttemptFt: s.ft + s.backoffMs,
      backoffMs: nextBackoff(s.backoffMs),
      tx: { ...this.state.tx, phase: 'idle', retry: 0, espPending: false },
    };
    this.emit('BACKOFF', { seq: tx.seq, wait_ms: s.backoffMs }, { tone: 'warn', summary: `seq ${tx.seq}: ${T.TX_MAX_RETRY} attempts failed — next try in ${s.backoffMs / 1000} s` });
  }

  protected onAction(id: string) {
    if (id === 'send-now') this.pendingManual = true;
    if (id === 'power-cycle') {
      this.halt();
      this.powerOn();
    }
    if (id === 'clear-queue') {
      this.store.set(KEY.queue, '[]');
      this.store.set(KEY.seq, '0');
      this.setState({ queue: [], tx: { ...this.state.tx, phase: 'idle', espPending: false } });
      this.emit('SD_FORMATTED', {}, { tone: 'warn', summary: 'SD card formatted: queue and seq.dat cleared' });
    }
  }

  reset() {
    this.halt();
    super.reset();
    this.powerOn();
  }

  // --- what the LEDs show (ESP32 updateRunLedState / updateLedErrorFlags) -----------------------

  runLed(): 'boot' | 'cloud' | 'wait' {
    if (this.clock() < this.state.bootUntil) return 'boot';
    return this.activeIf() !== null ? 'cloud' : 'wait';
  }

  /** ERR LED blinks per pattern: 3 network down > 30 s, 2 STM32 link lost, 1 a module error, 0 off. */
  errBlinks(): 0 | 1 | 2 | 3 {
    const s = this.state;
    if (s.netDownSinceFt !== null && s.ft - s.netDownSinceFt >= T.NM_NET_DOWN_GRACE_MS) return 3;
    if (s.stmLostSinceFt !== null && s.ft - s.stmLostSinceFt >= T.STM_COMM_TIMEOUT_MS + T.STM_COMM_CONFIRM_MS) return 2;
    const cfg = s.loaded.config;
    const addon = cfg.addonType.toLowerCase();
    const dht = s.faults.dht && s.ft - s.bootedAtFt >= T.DHT_ERROR_ENABLE_DELAY_MS;
    const module = s.faults.rtc || dht || s.faults.ads || s.faults.sd || (addon === 'ekspansi_input' && s.faults.expansion) || (addon === 'gsm' && s.faults.gsm);
    return module ? 1 : 0;
  }

  /** Wall-clock milliseconds until the next retry, for the queue panel. */
  backoffLeftMs(): number {
    const s = this.state;
    if (s.tx.phase !== 'idle' || !s.queue.length) return 0;
    return Math.max(0, (s.nextAttemptFt - s.ft) / s.timeScale);
  }

  configNotes(): ConfigNote[] {
    return this.state.loaded.notes;
  }

  stateRows(): StateRow[] {
    const s = this.state;
    const cfg = s.loaded.config;
    return [
      { label: 'Box ID', value: String(cfg.boxID), mono: true },
      { label: 'Transport', value: `${cfg.transport.type} · ${cfg.transport.host}:${cfg.transport.port} ${cfg.transport.path}`, mono: true },
      { label: 'Network', value: this.activeIf() ?? 'down', tone: this.activeIf() ? 'ok' : 'warn' },
      { label: 'Queue', value: String(s.queue.length), mono: true },
      { label: 'Next seq', value: String(s.nextSeq), mono: true },
      { label: 'Last ACK', value: String(s.lastAckedSeq || '—'), mono: true },
    ];
  }

  samplePayload() {
    return JSON.parse(
      buildPayload({ epoch: 1_796_634_930, temp10: 295, hum10: 612, digMask: 1, digWidth: NUM_INPUTS, an: [0, 0, 0, 0], qMask: 1, seq: 1024 }),
    ) as Record<string, unknown>;
  }
}
