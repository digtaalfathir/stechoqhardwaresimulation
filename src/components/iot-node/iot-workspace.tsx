import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { NUM_INPUTS, NUM_INPUTS_TOTAL, SAMPLE_CONFIG, loadConfig, oneDecimal, tenths, type ConfigNote } from '../../simulators/iot-node/firmware';
import {
  FIELD_DEVICES,
  fieldDeviceLabel,
  type AnalogMode,
  type Fault,
  type IotNodeSimulator,
  type LogEntry,
} from '../../simulators/iot-node/iot-node';
import type { SimEvent } from '../../simulators/core/types';
import { useSimulator } from '../../lib/use-simulator';
import { useT, type Translate } from '../../lib/i18n';
import { CopyButton } from '../copy-button';
import { EventStream, PayloadInspector } from '../event-stream';
import { CommunicationLog, ConfigPanel } from '../workspace';
import { IotScene } from './iot-scene';
import './iot.css';

/**
 * The IoT Node workspace: the node and its field beside how its messages are
 * doing, the network and the faults; below, config.json (the BLE app's job),
 * the analog inputs, the wiring, the send log and how to connect the
 * practice server.
 */
export function IotNodeWorkspace({ sim }: { sim: IotNodeSimulator }) {
  useSimulator(sim);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const selected: SimEvent | null = sim.events.find((e) => e.seq === selectedSeq) ?? sim.events[0] ?? null;

  // The node is powered as soon as the workspace opens.
  useEffect(() => {
    if (sim.status === 'OFFLINE') sim.applyConfig({});
  }, [sim]);

  return (
    <>
      <StatusBar sim={sim} />
      <div className="iot-top">
        <IotScene sim={sim}>
          <Strip sim={sim} />
        </IotScene>
        <div className="iot-side">
          <Delivery sim={sim} />
          <Network sim={sim} />
          <Faults sim={sim} />
        </div>
      </div>
      <div className="iot-mid">
        <ConfigJson sim={sim} />
        <div className="iot-side">
          <Analog sim={sim} />
          <Wiring sim={sim} />
        </div>
      </div>
      <SendLog sim={sim} />
      <Guide sim={sim} />
      <div className="ws-row stream-inspect">
        <EventStream
          events={sim.events}
          selectedSeq={selected?.seq ?? null}
          onSelect={setSelectedSeq}
          onClear={() => {
            sim.clearEvents();
            setSelectedSeq(null);
          }}
        />
        <PayloadInspector event={selected} fallback={sim.samplePayload()} />
      </div>
      <div className="ws-row">
        <CommunicationLog events={sim.events} />
      </div>
    </>
  );
}

function StatusBar({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const [settings, setSettings] = useState(false);
  const st = sim.state;
  const cfg = st.loaded.config;
  const active = sim.activeIf();
  return (
    <>
      <section className="panel iot-status">
        <span className={`iot-dot ${active ? 'on' : 'off'}`} />
        <span className="iot-kv">
          <span className="muted">Box</span> <b>{cfg.boxID}</b>
        </span>
        <span className="iot-kv">
          <span className="muted">{t('iot.transport', 'Transport')}</span>{' '}
          <b>
            {cfg.transport.type} · {cfg.transport.host || '—'}:{cfg.transport.port}
            {cfg.transport.type.toLowerCase() === 'tcp' ? '' : ` ${cfg.transport.path}`}
          </b>
        </span>
        <span className="iot-kv">
          <span className="muted">{t('iot.network', 'Network')}</span> <b>{cfg.mode}{active ? ` · ${active}` : ` · ${t('iot.down', 'down')}`}</b>
        </span>
        {cfg.transport.ssl && <span className="chip t-warn">{t('iot.ssl', 'ssl: true is ignored by the firmware — no TLS')}</span>}
        <span className="spacer" />
        {st.timeScale > 1 && <span className="iot-fast">{t('iot.fast', 'Time sped up — differs from the hardware')}</span>}
        <span className={`chip${st.bridge === 'up' ? ' t-ok' : st.bridge === 'down' ? ' t-error' : ''}`}>
          {st.bridge === 'up' ? t('iot.bridge.up', 'Bridge ready') : st.bridge === 'down' ? t('iot.bridge.down', 'Bridge offline') : t('iot.bridge.checking', 'Looking for the bridge…')}
        </span>
        <button type="button" className="btn btn-sm" aria-expanded={settings} onClick={() => setSettings((v) => !v)}>
          ⚙ {t('iot.settings', 'Settings')}
        </button>
      </section>
      {settings && <ConfigPanel key={sim.meta.id} sim={sim} />}
      {st.bridge === 'down' && <StartBridge />}
    </>
  );
}

const BRIDGE_FILE = 'iot-node-bridge.mjs';

function StartBridge() {
  const t = useT();
  const file = new URL(BRIDGE_FILE, location.href.split('#')[0]).href;
  const lines: [string, string][] = [
    ['Linux / macOS / CMD', `curl -fsSL ${file} -o ${BRIDGE_FILE} && node ${BRIDGE_FILE}`],
    ['PowerShell', `irm ${file} -OutFile ${BRIDGE_FILE}; node ${BRIDGE_FILE}`],
    [t('iot.start.repo', 'In this repository'), 'npm run iot-node-bridge'],
  ];
  return (
    <section className="panel iot-start">
      <h3>{t('iot.start.title', 'Start the IoT Node bridge')}</h3>
      <p>
        {t(
          'iot.start.note',
          'A page cannot open TCP or MQTT connections, so a small bridge does the sending, as the node’s ESP32 would. It is one file that needs only Node 20+ and listens on 127.0.0.1:8202. Messages wait in the queue until it is running.',
        )}
      </p>
      {lines.map(([label, command]) => (
        <div key={label} className="iot-cmd">
          <span className="muted">{label}</span>
          <code>{command}</code>
          <CopyButton text={command} />
        </div>
      ))}
    </section>
  );
}

function Strip({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const fast = sim.state.timeScale > 1;
  return (
    <div className="iot-strip">
      <button type="button" className="btn btn-sm btn-primary" onClick={() => sim.run('send-now')}>
        {t('iot.sendnow', 'Send now')}
      </button>
      <label className="iot-switch">
        <input type="checkbox" checked={fast} onChange={(e) => sim.setTimeScale(e.target.checked ? 60 : 1)} />
        {t('iot.speed', 'Speed up time ×60')}
      </label>
      <button type="button" className="btn btn-sm" onClick={() => sim.run('power-cycle')}>
        {t('iot.powercycle', 'Power cycle')}
      </button>
      <small className="muted">{t('iot.hint', 'Click a sensor to switch it; hold the push button at least 0.5 s — the firmware debounces 500 ms. Outputs follow the rules only.')}</small>
    </div>
  );
}

const fmtMs = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);

function Delivery({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const st = sim.state;
  const tx = st.tx;
  const head = st.queue[0];
  const nextPeriodic = Math.max(0, (900_000 - (st.ft - st.lastLogFt)) / st.timeScale);
  const backoff = sim.backoffLeftMs();
  const state =
    tx.phase === 'wait'
      ? tx.inFlight
        ? t('iot.tx.sending', 'sending seq {seq} (attempt {n}/3)').replace('{seq}', String(tx.seq)).replace('{n}', String(tx.retry + 1))
        : tx.espPending
          ? t('iot.tx.held', 'seq {seq} held by the ESP32 — no network').replace('{seq}', String(tx.seq))
          : t('iot.tx.wait', 'seq {seq}: no ACK yet, the STM32 waits (attempt {n}/3)').replace('{seq}', String(tx.seq)).replace('{n}', String(tx.retry + 1))
      : backoff > 0
        ? t('iot.tx.backoff', 'back-off: next try in {s}').replace('{s}', fmtMs(backoff))
        : st.queue.length
          ? t('iot.tx.ready', 'ready to send')
          : t('iot.tx.idle', 'idle — queue empty');
  return (
    <section className="panel iot-delivery">
      <div className="panel-head">
        <span className="panel-title">{t('iot.delivery', 'Delivery')}</span>
        <span className="spacer" />
        <span className={`chip${st.queue.length ? ' t-warn' : ' t-ok'}`}>
          {st.queue.length} {t('iot.queued', 'in queue')}
        </span>
      </div>
      <dl className="iot-facts">
        <div>
          <dt>{t('iot.lastack', 'Last ACK')}</dt>
          <dd>{st.lastAckedSeq || '—'}</dd>
        </div>
        <div>
          <dt>{t('iot.nextseq', 'Next seq')}</dt>
          <dd>{st.nextSeq}</dd>
        </div>
        <div>
          <dt>{t('iot.head', 'Oldest in queue')}</dt>
          <dd>{head ? head.seq : '—'}</dd>
        </div>
        <div>
          <dt>{t('iot.periodic', 'Periodic message in')}</dt>
          <dd>{fmtMs(nextPeriodic)}</dd>
        </div>
      </dl>
      <p className={`iot-txstate ${tx.phase}`}>{state}</p>
      {st.queue.some((q) => q.ram) && <p className="iot-warn">{t('iot.ram', 'Some messages live in RAM only: the SD card failed when they were logged.')}</p>}
    </section>
  );
}

function Network({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const st = sim.state;
  const cfg = st.loaded.config;
  const links: [keyof typeof st.links, string, string][] = [
    ['lan', t('iot.lan', 'LAN cable'), 'ethernet'],
    ['wifi', t('iot.wifi', 'Wi-Fi access point'), 'wifi'],
    ['gsm', t('iot.gsm', 'GSM signal'), 'gsm'],
  ];
  const run = sim.runLed();
  const err = sim.errBlinks();
  return (
    <section className="panel iot-network">
      <div className="panel-head">
        <span className="panel-title">{t('iot.net', 'Network')}</span>
        <span className="spacer" />
        <span className="iot-leds">
          <i className={`iot-ledchip run ${run}`} /> RUN · {run === 'boot' ? t('iot.run.boot', 'booting') : run === 'cloud' ? t('iot.run.cloud', 'network up') : t('iot.run.wait', 'waiting for network')}
          <i className={`iot-ledchip err e${err}`} /> ERR · {err ? `${err}×` : t('iot.err.none', 'off')}
        </span>
      </div>
      <div className="iot-links">
        {links.map(([key, label, mode]) => (
          <label key={key} className="iot-switch">
            <input type="checkbox" checked={st.links[key]} onChange={(e) => sim.setLink(key, e.target.checked)} />
            {label}
            {(cfg.mode.toLowerCase() === mode || (cfg.mode.toLowerCase() === 'hybrid' && key !== 'gsm')) && <span className="chip">{t('iot.used', 'used')}</span>}
          </label>
        ))}
      </div>
      {cfg.mode.toLowerCase() !== 'ethernet' && cfg.mode.toLowerCase() !== 'gsm' && !cfg.wifi.ssid && (
        <p className="iot-warn">{t('iot.nossid', 'wifi.ssid is empty in config.json: the node never joins Wi-Fi.')}</p>
      )}
      <p className="muted iot-note">{t('iot.errnote', 'ERR: 3 blinks = no network for 30 s, 2 = STM32 link lost, 1 = a module fails.')}</p>
    </section>
  );
}

function Faults({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const st = sim.state;
  const addon = st.loaded.config.addonType.toLowerCase();
  const faults: [Fault, string][] = [
    ['noAck', t('iot.f.noack', 'Server sends no ACK')],
    ['dht', t('iot.f.dht', 'DHT22 error')],
    ['ads', t('iot.f.ads', 'ADS1115 error')],
    ['sd', t('iot.f.sd', 'SD card error')],
    ['rtc', t('iot.f.rtc', 'RTC error')],
    ['stm', t('iot.f.stm', 'STM32 link error')],
    ...(addon === 'ekspansi_input' ? [['expansion', t('iot.f.exp', 'Expansion not detected')] as [Fault, string]] : []),
    ...(addon === 'gsm' ? [['gsm', t('iot.f.gsm', 'GSM module error')] as [Fault, string]] : []),
  ];
  return (
    <section className="panel iot-faults">
      <div className="panel-head">
        <span className="panel-title">{t('iot.faults', 'Inject a fault')}</span>
      </div>
      <div className="iot-fault-list">
        {faults.map(([key, label]) => (
          <button key={key} type="button" className={`iot-fault${st.faults[key] ? ' on' : ''}`} aria-pressed={st.faults[key]} onClick={() => sim.setFault(key, !st.faults[key])}>
            {label}
          </button>
        ))}
      </div>
      <p className="muted iot-note">
        {t('iot.faultnote', 'As the firmware does: DHT sends its last good reading, ADS sends 0, RTC sends 2000-01-01, SD keeps the queue in RAM only.')}
      </p>
    </section>
  );
}

// --- config.json -----------------------------------------------------------------------

type Doc = Record<string, Record<string, unknown> | unknown[] | unknown>;

function noteText(n: ConfigNote, t: Translate): string {
  switch (n.code) {
    case 'missing':
      return t('iot.n.missing', 'No config.json: the built-in defaults run (ethernet, tcp, no host, no rules).');
    case 'parse-error':
      return t('iot.n.parse', 'config.json is not valid JSON ({detail}): the built-in defaults run and no rules are sent.').replace('{detail}', n.detail);
    case 'mode-unknown':
      return t('iot.n.mode', 'network.mode "{v}" is unknown: forced to ethernet.').replace('{v}', n.value);
    case 'priority-unknown':
      return t('iot.n.priority', 'network.priority "{v}" is unknown: forced to ethernet.').replace('{v}', n.value);
    case 'transport-unknown':
      return t('iot.n.transport', 'transport.type "{v}" is unknown: forced to tcp.').replace('{v}', n.value);
    case 'gsm-no-ws':
      return t('iot.n.gsmws', 'GSM does not support WebSocket: transport forced to tcp.');
    case 'ws-needs-wifi':
      return t('iot.n.wswifi', 'ws only runs with network.mode wifi (now {m}): transport forced to tcp.').replace('{m}', n.mode);
    case 'gsm-needs-addon':
      return t('iot.n.gsmaddon', 'network.mode gsm needs addon.type gsm: mode forced to wifi.');
    case 'ssl-ignored':
      return t('iot.n.ssl', 'transport.ssl is read but never used by the firmware: the connection stays plain, without TLS.');
  }
}

function ConfigJson({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const saved = sim.state.configText;
  const [draft, setDraft] = useState(saved);
  const [raw, setRaw] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => setDraft(saved), [saved]);

  const preview = useMemo(() => loadConfig(draft), [draft]);
  let doc: Doc | null = null;
  try {
    const parsed: unknown = JSON.parse(draft);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) doc = parsed as Doc;
  } catch {
    doc = null;
  }
  const dirty = draft !== saved;
  const get = (section: string, key: string): unknown => ((doc?.[section] ?? {}) as Record<string, unknown>)[key];
  const set = (section: string, key: string, value: unknown) => {
    const next: Doc = { ...(doc ?? {}) };
    next[section] = { ...((next[section] as object) ?? {}), [key]: value };
    setDraft(JSON.stringify(next, null, 2));
  };
  const rules = Array.isArray(doc?.rules) ? (doc!.rules as unknown[]).map(String) : [];
  const ruleFor = (q: number) => {
    const r = [...rules].reverse().find((x) => x.startsWith(`Q${q}:`)) ?? `Q${q}:OFF:`;
    const [, logic = 'OFF', inputs = ''] = r.split(':');
    return { logic, inputs };
  };
  const setRule = (q: number, logic: string, inputs: string) => {
    const others = rules.filter((x) => !x.startsWith(`Q${q}:`));
    const all = [...others, `Q${q}:${logic}:${logic === 'OFF' ? '' : inputs.replace(/\s+/g, '')}`].sort((a, b) => a.localeCompare(b));
    setDraft(JSON.stringify({ ...(doc ?? {}), rules: all }, null, 2));
  };
  const download = () => {
    const blob = new Blob([sim.exportConfig()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'config.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const str = (s: string, k: string) => (typeof get(s, k) === 'string' ? (get(s, k) as string) : '');
  const text = (s: string, k: string, label: string, placeholder = '') => (
    <label className="iot-field">
      <span>{label}</span>
      <input value={str(s, k)} placeholder={placeholder} spellCheck={false} onChange={(e) => set(s, k, e.target.value)} />
    </label>
  );
  const select = (s: string, k: string, label: string, options: string[]) => (
    <label className="iot-field">
      <span>{label}</span>
      <select value={str(s, k)} onChange={(e) => set(s, k, e.target.value)}>
        {!options.includes(str(s, k)) && <option value={str(s, k)}>{str(s, k) || '—'}</option>}
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    </label>
  );
  const mode = str('network', 'mode').toLowerCase();

  return (
    <section className="panel iot-config">
      <div className="panel-head">
        <span className="panel-title">config.json</span>
        <span className="chip">{t('iot.cfg.ble', 'replaces the BLE app')}</span>
        <span className="spacer" />
        {dirty && <span className="chip t-warn">{t('iot.cfg.dirty', 'not saved')}</span>}
        <button type="button" className="btn btn-sm" onClick={() => setRaw((v) => !v)}>
          {raw ? t('iot.cfg.form', 'Form') : 'JSON'}
        </button>
      </div>
      <div className="iot-config-body">
        {raw || !doc ? (
          <textarea className="iot-json" value={draft} spellCheck={false} onChange={(e) => setDraft(e.target.value)} aria-label="config.json" />
        ) : (
          <div className="iot-form">
            <fieldset>
              <legend>{t('iot.cfg.device', 'Device')}</legend>
              <label className="iot-field">
                <span>device.boxID</span>
                <input type="number" min={0} max={65535} value={typeof get('device', 'boxID') === 'number' ? (get('device', 'boxID') as number) : ''} onChange={(e) => set('device', 'boxID', e.target.value === '' ? '' : Number(e.target.value))} />
              </label>
              {select('addon', 'type', 'addon.type', ['none', 'ekspansi_input', 'gsm'])}
            </fieldset>
            <fieldset>
              <legend>{t('iot.cfg.network', 'Network')}</legend>
              {select('network', 'mode', 'network.mode', ['ethernet', 'wifi', 'hybrid', 'gsm'])}
              {select('network', 'priority', 'network.priority', ['ethernet', 'wifi'])}
              {(mode === 'wifi' || mode === 'hybrid') && (
                <>
                  {text('wifi', 'ssid', 'wifi.ssid', 'e.g. LAB-WIFI')}
                  <label className="iot-field">
                    <span>wifi.password</span>
                    <input type="password" value={str('wifi', 'password')} onChange={(e) => set('wifi', 'password', e.target.value)} autoComplete="off" />
                  </label>
                </>
              )}
              {(mode === 'ethernet' || mode === 'hybrid') && (
                <label className="iot-field check">
                  <input type="checkbox" checked={get('ethernet', 'dhcp') !== false} onChange={(e) => set('ethernet', 'dhcp', e.target.checked)} />
                  <span>ethernet.dhcp</span>
                </label>
              )}
              {(mode === 'ethernet' || mode === 'hybrid') && get('ethernet', 'dhcp') === false && (
                <>
                  {text('ethernet', 'ip', 'ethernet.ip', '192.168.1.50')}
                  {text('ethernet', 'subnet', 'ethernet.subnet', '255.255.255.0')}
                  {text('ethernet', 'gateway', 'ethernet.gateway')}
                  {text('ethernet', 'dns1', 'ethernet.dns1')}
                </>
              )}
              {mode === 'gsm' && text('gsm', 'apn', 'gsm.apn')}
            </fieldset>
            <fieldset>
              <legend>{t('iot.cfg.transport', 'Transport')}</legend>
              {select('transport', 'type', 'transport.type', ['tcp', 'httppost', 'mqtt', 'ws'])}
              {text('transport', 'host', 'transport.host', '127.0.0.1')}
              <label className="iot-field">
                <span>transport.port</span>
                <input type="number" min={1} max={65535} value={typeof get('transport', 'port') === 'number' ? (get('transport', 'port') as number) : ''} onChange={(e) => set('transport', 'port', e.target.value === '' ? '' : Number(e.target.value))} />
              </label>
              {text('transport', 'path', 'transport.path', '/')}
              <label className="iot-field check">
                <input type="checkbox" checked={get('transport', 'ssl') === true} onChange={(e) => set('transport', 'ssl', e.target.checked)} />
                <span>transport.ssl</span>
              </label>
            </fieldset>
            <fieldset className="iot-rules">
              <legend>rules</legend>
              {[1, 2, 3, 4].map((q) => {
                const r = ruleFor(q);
                return (
                  <div key={q} className="iot-rule">
                    <b>Q{q}</b>
                    <select value={['OFF', 'OR', 'AND', 'NOT'].includes(r.logic) ? r.logic : 'OFF'} onChange={(e) => setRule(q, e.target.value, r.inputs)} aria-label={`Q${q} logic`}>
                      {['OFF', 'OR', 'AND', 'NOT'].map((l) => (
                        <option key={l}>{l}</option>
                      ))}
                    </select>
                    <input value={r.inputs} disabled={r.logic === 'OFF'} placeholder="I1,I2" spellCheck={false} onChange={(e) => setRule(q, r.logic, e.target.value)} aria-label={`Q${q} inputs`} />
                  </div>
                );
              })}
              <small className="muted">{t('iot.cfg.rulesnote', 'NOT uses the first input only. I12–I19 need addon.type ekspansi_input.')}</small>
            </fieldset>
          </div>
        )}
        {(dirty ? preview.notes : sim.configNotes()).length > 0 && (
          <ul className="iot-notes">
            {(dirty ? preview.notes : sim.configNotes()).map((n, i) => (
              <li key={i} className={n.code === 'ssl-ignored' ? 'info' : ''}>
                {noteText(n, t)}
              </li>
            ))}
          </ul>
        )}
        <div className="iot-config-actions">
          <button type="button" className="btn btn-sm btn-primary" disabled={!dirty} onClick={() => sim.saveConfig(draft)}>
            {t('iot.cfg.save', 'Save to the node (restarts the ESP32)')}
          </button>
          <button type="button" className="btn btn-sm" disabled={!dirty} onClick={() => setDraft(saved)}>
            {t('iot.cfg.revert', 'Revert')}
          </button>
          <span className="spacer" />
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setDraft(await f.text());
              e.target.value = '';
            }}
          />
          <button type="button" className="btn btn-sm" onClick={() => fileInput.current?.click()}>
            {t('iot.cfg.import', 'Import config.json')}
          </button>
          <button type="button" className="btn btn-sm" onClick={download}>
            {t('iot.cfg.export', 'Export config.json')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setDraft(JSON.stringify(SAMPLE_CONFIG, null, 2))}>
            {t('iot.cfg.sample', 'Sample')}
          </button>
        </div>
        <p className="muted iot-note">{t('iot.cfg.note', 'The same file as on the hardware: import one from a node, or export this one to load it over BLE. It stays in this browser; the Wi-Fi password included.')}</p>
      </div>
    </section>
  );
}

// --- analog, environment, wiring --------------------------------------------------------

const MODES: AnalogMode[] = ['const', 'sine', 'triangle', 'noise', 'step', 'drift'];

function Analog({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const st = sim.state;
  const now = sim.analogNow();
  const num = (v: string, fallback: number) => (v.trim() === '' || !Number.isFinite(Number(v)) ? fallback : Number(v));
  return (
    <section className="panel iot-analog">
      <div className="panel-head">
        <span className="panel-title">{t('iot.analog', 'Analog inputs & DHT22')}</span>
        <span className="spacer" />
        <span className="chip">an_in = PWM 0–255</span>
      </div>
      <div className="scroll-x">
      <table className="iot-table">
        <thead>
          <tr>
            <th>Ch</th>
            <th>{t('iot.an.mode', 'Signal')}</th>
            <th>{t('iot.an.base', 'Base V')}</th>
            <th>{t('iot.an.amp', 'Amp V')}</th>
            <th>{t('iot.an.period', 'Period s')}</th>
            <th>V</th>
            <th>an_in</th>
          </tr>
        </thead>
        <tbody>
          {st.analog.map((c, i) => (
            <tr key={i}>
              <td className="mono">A{i + 1}</td>
              <td>
                <select value={c.mode} onChange={(e) => sim.setAnalog(i, { mode: e.target.value as AnalogMode })} aria-label={`A${i + 1} signal`}>
                  {MODES.map((m) => (
                    <option key={m} value={m}>
                      {t(`iot.an.${m}`, m)}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input type="number" step={0.05} min={0} max={4.096} value={c.base} onChange={(e) => sim.setAnalog(i, { base: num(e.target.value, c.base) })} aria-label={`A${i + 1} base`} />
              </td>
              <td>
                <input type="number" step={0.05} value={c.amp} disabled={c.mode === 'const'} onChange={(e) => sim.setAnalog(i, { amp: num(e.target.value, c.amp) })} aria-label={`A${i + 1} amplitude`} />
              </td>
              <td>
                <input type="number" step={1} min={0.1} value={c.period} disabled={c.mode === 'const' || c.mode === 'noise'} onChange={(e) => sim.setAnalog(i, { period: num(e.target.value, c.period) })} aria-label={`A${i + 1} period`} />
              </td>
              <td className="mono">{st.faults.ads ? '—' : now[i].volts.toFixed(3)}</td>
              <td className="mono">
                <b>{now[i].pwm}</b>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <div className="iot-env">
        <label className="iot-field">
          <span>{t('iot.temp', 'Temperature °C')}</span>
          <input type="number" step={0.1} value={st.temp} onChange={(e) => sim.setEnv(num(e.target.value, st.temp), st.hum)} />
        </label>
        <label className="iot-field">
          <span>{t('iot.hum', 'Humidity %')}</span>
          <input type="number" step={0.1} min={0} max={100} value={st.hum} onChange={(e) => sim.setEnv(st.temp, num(e.target.value, st.hum))} />
        </label>
        <span className="muted iot-note">
          {t('iot.sentas', 'sent as')} <code>{`"temp":${oneDecimal(tenths(st.faults.dht ? st.dhtTemp : st.temp))},"hum":${oneDecimal(tenths(st.faults.dht ? st.dhtHum : st.hum))}`}</code>
        </span>
      </div>
    </section>
  );
}

function Wiring({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const st = sim.state;
  const expansion = st.loaded.config.addonType.toLowerCase() === 'ekspansi_input';
  const count = expansion ? NUM_INPUTS_TOTAL : NUM_INPUTS;
  return (
    <section className="panel iot-wiring">
      <div className="panel-head">
        <span className="panel-title">{t('iot.wiring', 'Wiring')}</span>
        <span className="spacer" />
        <span className="muted iot-note">{t('iot.wiring.note', 'What is connected to each input terminal')}</span>
      </div>
      <div className="iot-wiring-grid">
        {Array.from({ length: count }, (_, i) => (
          <label key={i} className={`iot-wire-row${(st.published >> i) & 1 ? ' on' : ''}`}>
            <b>I{i + 1}</b>
            <select value={st.wiring[i]} onChange={(e) => sim.setWiring(i, e.target.value as (typeof FIELD_DEVICES)[number])}>
              {FIELD_DEVICES.map((d) => (
                <option key={d} value={d}>
                  {fieldDeviceLabel(d)}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </section>
  );
}

// --- send log -------------------------------------------------------------------------------

function SendLog({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const [open, setOpen] = useState<number | null>(null);
  const log = sim.state.log;
  const time = (iso: string | null) => (iso ? iso.slice(11, 23) : '—');
  const outcome = (e: LogEntry) =>
    ({
      ok: t('iot.o.ok', 'ACK'),
      'no-ack': t('iot.o.noack', 'no ACK'),
      error: t('iot.o.error', 'error'),
      'no-network': t('iot.o.nonet', 'no network'),
      'no-stm': t('iot.o.nostm', 'STM32 link'),
      'bridge-down': t('iot.o.bridge', 'bridge offline'),
    })[e.outcome];
  return (
    <section className="panel iot-log">
      <div className="panel-head">
        <span className="panel-title">{t('iot.log', 'Send log')}</span>
        <span className="chip">{log.length}</span>
        <span className="spacer" />
        <span className="muted iot-note">{t('iot.log.note', 'Each attempt: seq, transport, when it went, when the ACK came, and the full payload.')}</span>
      </div>
      {log.length === 0 ? (
        <p className="empty">{t('iot.log.empty', 'Nothing sent yet. Switch an input, or press Send now.')}</p>
      ) : (
        <div className="scroll-x">
          <table className="iot-table iot-logtable">
            <thead>
              <tr>
                <th>seq</th>
                <th>{t('iot.transport', 'Transport')}</th>
                <th>{t('iot.attempt', 'Try')}</th>
                <th>{t('iot.sent', 'Sent')}</th>
                <th>ACK</th>
                <th>{t('iot.result', 'Result')}</th>
                <th>{t('iot.detail', 'Detail')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {log.slice(0, 60).map((e) => (
                <Fragment key={e.id}>
                  <tr className={e.outcome === 'ok' ? 'ok' : e.detail === 'sending…' ? 'busy' : 'bad'} onClick={() => setOpen(open === e.id ? null : e.id)}>
                    <td className="mono">{e.seq}</td>
                    <td className="mono">{e.transport}</td>
                    <td className="mono">{e.attempt}/3</td>
                    <td className="mono">{time(e.sentAt)}</td>
                    <td className="mono">{time(e.ackAt)}</td>
                    <td>
                      <span className={`iot-pill ${e.outcome === 'ok' ? 'ok' : e.detail === 'sending…' ? 'busy' : 'bad'}`}>{e.detail === 'sending…' ? '…' : outcome(e)}</span>
                    </td>
                    <td className="iot-detail">{e.detail}</td>
                    <td onClick={(ev) => ev.stopPropagation()}>
                      <CopyButton text={e.payload} />
                    </td>
                  </tr>
                  {open === e.id && (
                    <tr className="iot-expand">
                      <td colSpan={8}>
                        <pre>{e.payload}</pre>
                        {e.response && <pre className="resp">{e.response}</pre>}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// --- connection guide -------------------------------------------------------------------------

function Guide({ sim }: { sim: IotNodeSimulator }) {
  const t = useT();
  const cfg = sim.state.loaded.config;
  const [tab, setTab] = useState(() => cfg.transport.type.toLowerCase());
  const box = cfg.boxID;
  const settings: Record<string, { transport: Record<string, unknown>; server: string; note: string }> = {
    tcp: {
      transport: { type: 'tcp', host: '127.0.0.1', port: 5001, path: '/' },
      server: 'npm start',
      note: t('iot.g.tcp', 'The node connects, sends "<length>\\n<json>" and reads one ACK line. path is not used.'),
    },
    httppost: {
      transport: { type: 'httppost', host: '127.0.0.1', port: 5002, path: '/wsiot' },
      server: 'npm start',
      note: t('iot.g.http', 'A plain HTTP/1.1 POST with Connection: close; the reply body is the ACK.'),
    },
    mqtt: {
      transport: { type: 'mqtt', host: '127.0.0.1', port: 1883, path: `iot/${box}/data` },
      server: 'MQTT_ACK_TOPIC_PREFIX=iot/ack/{deviceId} npm start',
      note: t(
        'iot.g.mqtt',
        'The firmware publishes to transport.path and waits for the ACK on iot/ack/<boxID>. The practice server answers on iot/<deviceId>/ack by default, so start it with the prefix below and set path to iot/<boxID>/data.',
      ),
    },
    ws: {
      transport: { type: 'ws', host: '127.0.0.1', port: 5002, path: '/wsiot' },
      server: 'npm start',
      note: t('iot.g.ws', 'Only with network.mode wifi (and an SSID). The json goes as one text message; the ACK comes back as text.'),
    },
  };
  const s = settings[tab] ?? settings.tcp;
  const apply = () => {
    let doc: Record<string, unknown> = {};
    try {
      doc = JSON.parse(sim.state.configText) as Record<string, unknown>;
    } catch {
      doc = JSON.parse(JSON.stringify(SAMPLE_CONFIG)) as Record<string, unknown>;
    }
    const next = { ...doc, transport: { ...((doc.transport as object) ?? {}), ...s.transport } } as Record<string, unknown>;
    if (tab === 'ws') {
      next.network = { ...((doc.network as object) ?? {}), mode: 'wifi' };
      const wifi = (doc.wifi as Record<string, unknown>) ?? {};
      if (!wifi.ssid) next.wifi = { ...wifi, ssid: 'LAB-WIFI' }; // without an SSID the node never joins Wi-Fi
    }
    sim.saveConfig(JSON.stringify(next, null, 2));
  };
  const ps = tab === 'mqtt' ? `$env:MQTT_ACK_TOPIC_PREFIX="iot/ack/{deviceId}"; npm start` : 'npm start';
  return (
    <section className="panel iot-guide">
      <div className="panel-head">
        <span className="panel-title">{t('iot.guide', 'Connect the practice server')}</span>
        <span className="muted">Server-IoT-Node · TCP 5001 · HTTP / WebSocket 5002 /wsiot · MQTT 1883</span>
      </div>
      <nav className="iot-tabs" aria-label="transport">
        {Object.keys(settings).map((k) => (
          <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)}>
            {k}
          </button>
        ))}
      </nav>
      <div className="iot-guide-body">
        <div>
          <h3>config.json</h3>
          <pre className="iot-code">{JSON.stringify({ transport: s.transport, ...(tab === 'ws' ? { network: { mode: 'wifi' }, wifi: { ssid: 'LAB-WIFI' } } : {}) }, null, 2)}</pre>
          <button type="button" className="btn btn-sm btn-primary" onClick={apply}>
            {t('iot.g.apply', 'Use these settings')}
          </button>
        </div>
        <div>
          <h3>{t('iot.g.server', 'Run the server')}</h3>
          <p>{s.note}</p>
          <div className="iot-cmd">
            <span className="muted">Linux / macOS</span>
            <code>{s.server}</code>
            <CopyButton text={s.server} />
          </div>
          <div className="iot-cmd">
            <span className="muted">PowerShell</span>
            <code>{ps}</code>
            <CopyButton text={ps} />
          </div>
          <p className="muted iot-note">{t('iot.g.dash', 'Open http://127.0.0.1:5002/ for the server dashboard: each message appears there, and leaves this queue when its ACK arrives.')}</p>
        </div>
      </div>
    </section>
  );
}
