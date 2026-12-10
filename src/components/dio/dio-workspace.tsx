import { useEffect, useState } from 'react';
import type { ChannelKind, DigitalIoSimulator, ModbusAdu } from '../../simulators/digital-io/digital-io';
import type { SimEvent } from '../../simulators/core/types';
import { useSimulator } from '../../lib/use-simulator';
import { useT } from '../../lib/i18n';
import { useComments } from '../../lib/use-comments';
import { EventStream, PayloadInspector } from '../event-stream';
import { SendResult } from '../send-result';
import { CopyButton } from '../copy-button';
import { CommunicationLog, ConfigPanel } from '../workspace';
import { DioScene, inputDevice, outputName } from './dio-scene';
import './dio.css';

/**
 * The Remote I/O (Modbus) workspace: a generic Modbus TCP remote I/O with its
 * field devices beside the Modbus process image and the last frame taken
 * apart, then a table per direction. The local bridge serves Modbus TCP and
 * MQTT; REST is sent.
 */
export function DigitalIoWorkspace({ sim }: { sim: DigitalIoSimulator }) {
  useSimulator(sim);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const selected: SimEvent | null = sim.events.find((e) => e.seq === selectedSeq) ?? sim.events[0] ?? null;

  // The box is powered as soon as it is opened.
  useEffect(() => {
    if (sim.status === 'OFFLINE') sim.applyConfig({});
    sim.startBridgeSync();
    return () => sim.stopBridgeSync();
  }, [sim]);

  return (
    <>
      <StatusBar sim={sim} />
      <ConnectionGuide sim={sim} />
      <div className="dio-top">
        <DioScene sim={sim} />
        <ProcessImage sim={sim} />
      </div>
      {sim.restMode() && (
        <div className="ws-row">
          <SendResult sim={sim} />
        </div>
      )}
      <div className="dio-tables">
        <Channels sim={sim} kind="DI" />
        <Channels sim={sim} kind="DO" />
      </div>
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

/** Where the bridge says it listens; the configured values until it has answered. */
function useEndpoints(sim: DigitalIoSimulator) {
  const e = sim.state.endpoints;
  const [host, port] = (e?.modbusTcp ?? `${sim.cfg('ip')}:${sim.num('port')}`).split(':');
  const [mqttHost, mqttPort] = (e?.mqtt ?? '127.0.0.1:1884').split(':');
  return { modbusHost: host, modbusPort: port, mqttHost, mqttPort, unitId: e?.unitId ?? 1 };
}

const BRIDGE_FILE = 'remote-io-bridge.mjs';

/** How to start the bridge: the site serves the file, so a visitor needs only Node. */
function StartBridge() {
  const t = useT();
  const file = new URL(BRIDGE_FILE, location.href.split('#')[0]).href;
  const lines: [string, string][] = [
    ['Linux / macOS / CMD', `curl -fsSL ${file} -o ${BRIDGE_FILE} && node ${BRIDGE_FILE}`],
    ['PowerShell', `irm ${file} -OutFile ${BRIDGE_FILE}; node ${BRIDGE_FILE}`],
    [t('dio.start.repo', 'In this repository'), 'npm run remote-io-bridge'],
  ];
  return (
    <div className="dio-guide-start">
      <h3>{t('dio.start.title', 'Start the Remote I/O bridge')}</h3>
      <p>
        {t(
          'dio.start.note',
          'The bridge is one file that needs only Node 20+. It listens on 127.0.0.1 only: HTTP 8205, Modbus TCP 1502 and MQTT 1884 — change them with --http-port, --modbus-port and --mqtt-port.',
        )}
      </p>
      {lines.map(([label, command]) => (
        <div key={label} className="dio-guide-cmd">
          <span className="muted">{label}</span>
          <code>{command}</code>
          <CopyButton text={command} />
        </div>
      ))}
    </div>
  );
}

function ConnectionGuide({ sim }: { sim: DigitalIoSimulator }) {
  const t = useT();
  const transport = sim.cfg('transport');
  const base = sim.cfg('bridgeUrl').replace(/\/+$/, '');
  const topic = sim.cfg('topic').replace(/\/+$/, '');
  const protocols = ['REST', 'Modbus TCP', 'MQTT'] as const;
  const ep = useEndpoints(sim);
  // Open while the bridge is missing — that is when it is needed — folded once it answers, so the
  // module keeps its place on screen. A click overrides either way.
  const [pinned, setPinned] = useState<boolean | null>(null);
  const open = pinned ?? sim.state.bridge !== 'up';

  return (
    <section className="panel dio-guide">
      <div className="panel-head">
        <span className="panel-title">{t('dio.guide.title', 'Connection guide')}</span>
        <span className="muted">{t('dio.guide.caption', 'Choose a protocol to see how to connect an external client.')}</span>
        <span className="spacer" />
        <button type="button" className="btn btn-sm" aria-expanded={open} onClick={() => setPinned(!open)}>
          {open ? t('dio.guide.hide', 'Hide') : t('dio.guide.show', 'Show')}
        </button>
      </div>
      {open && (
        <>
          {sim.state.bridge !== 'up' && <StartBridge />}
          <nav className="dio-guide-tabs" aria-label={t('dio.guide.protocols', 'Connection protocols')}>
            {protocols.map((protocol) => (
              <button
                type="button"
                key={protocol}
                className="dio-guide-tab"
                aria-pressed={transport === protocol}
                onClick={() => sim.applyConfig({ transport: protocol })}
              >
                {protocol}
              </button>
            ))}
          </nav>
          {transport === 'REST' ? (
            <div className="dio-guide-body">
              <div>
                <h3>{t('dio.guide.rest.title', 'Try REST from PowerShell')}</h3>
                <p>{t('dio.guide.rest.note', 'Use the local HTTP bridge to read the shared state or write a channel.')}</p>
                <pre className="dio-guide-code">{`# Read the current I/O state
Invoke-RestMethod -Uri "${base}/api/io/state"

# Turn DO01 on
Invoke-RestMethod -Method Post -Uri "${base}/api/io/outputs" -ContentType "application/json" -Body '{"channel":"DO01","value":1}'`}</pre>
              </div>
              <div>
                <h3>{t('dio.guide.rest.inputs', 'Set an input')}</h3>
                <p>{t('dio.guide.rest.input.note', 'Use the inputs endpoint and a DI channel to simulate a sensor change.')}</p>
                <pre className="dio-guide-code">{`Invoke-RestMethod -Method Post -Uri "${base}/api/io/inputs" -ContentType "application/json" -Body '{"channel":"DI01","value":1}'`}</pre>
              </div>
            </div>
          ) : transport === 'Modbus TCP' ? (
            <div className="dio-guide-body">
              <div>
                <h3>{t('dio.guide.modbus.title', 'Connect a Modbus client')}</h3>
                <p>{t('dio.guide.modbus.note', 'Use a Modbus TCP client such as QModMaster or Modbus Poll. Set these connection values:')}</p>
                <pre className="dio-guide-code">{`Mode:     Modbus TCP
Host:     ${ep.modbusHost}
Port:     ${ep.modbusPort}
Unit ID:  ${ep.unitId}`}</pre>
              </div>
              <div>
                <h3>{t('dio.guide.modbus.map', 'Function codes and addresses')}</h3>
                <ul>
                  <li>{t('dio.guide.modbus.fc02', 'FC02 reads DI; start address 0 = DI01.')}</li>
                  <li>{t('dio.guide.modbus.fc01', 'FC01 reads DO; start address 0 = DO01.')}</li>
                  <li>{t('dio.guide.modbus.fc05', 'FC05 / FC15 write DO coils; address 0 = DO01.')}</li>
                </ul>
                <p className="dio-guide-warning">{t('dio.guide.modbus.warning', 'Do not open this address in a browser: Modbus TCP is binary, not HTTP.')}</p>
              </div>
            </div>
          ) : (
            <div className="dio-guide-body">
              <div>
                <h3>{t('dio.guide.mqtt.title', 'Connect an MQTT client')}</h3>
                <p>{t('dio.guide.mqtt.note', 'In MQTT Explorer, create an MQTT/TCP connection with no TLS and no username or password.')}</p>
                <pre className="dio-guide-code">{`Host: ${ep.mqttHost}
Port: ${ep.mqttPort}
Authentication: none
Subscribe: ${topic}/#`}</pre>
              </div>
              <div>
                <h3>{t('dio.guide.mqtt.publish', 'Publish a command')}</h3>
                <pre className="dio-guide-code">{`Topic: ${topic}/outputs/set
Payload: {"channel":"DO01","value":1}

Topic: ${topic}/inputs/set
Payload: {"channel":"DI01","value":1}`}</pre>
                <p>{t('dio.guide.mqtt.state', 'Watch /state for the retained I/O state and /events for changes.')}</p>
              </div>
              <p className="dio-guide-warning">{t('dio.guide.mqtt.warning', 'This broker has no authentication and is for localhost only. Do not expose it to your LAN or the internet.')}</p>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function StatusBar({ sim }: { sim: DigitalIoSimulator }) {
  const t = useT();
  const [settings, setSettings] = useState(false);
  const transport = sim.cfg('transport');
  const online = sim.status !== 'OFFLINE';
  const bridge = sim.state.bridge;
  const field = (key: string) => sim.configFields.find((f) => f.key === key)?.options ?? [];
  return (
    <>
      <section className="panel dio-status">
        <span className={`dio-dot${online ? ' on' : ''}`} />
        <span className="dio-kv">
          <span className="muted">{t('dio.module', 'Module')}</span>{' '}
          <b>
            {sim.cfg('deviceId')} · {transport === 'REST' ? sim.cfg('endpoint') : transport === 'MQTT' ? sim.cfg('topic') : `${sim.cfg('ip')}:${sim.num('port')}`}
          </b>
        </span>
        {transport === 'Modbus TCP' && (
          <span className="dio-kv">
            <span className="muted">Unit</span> <b>1</b>
          </span>
        )}
        <label className="dio-kv">
          <span className="muted">{t('dio.transport', 'Transport')}</span>{' '}
          <select className="dio-select" value={transport} onChange={(e) => sim.applyConfig({ transport: e.target.value })}>
            {field('transport').map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        <label className="dio-kv">
          <span className="muted">{t('dio.channels', 'Channels')}</span>{' '}
          <select className="dio-select" value={sim.cfg('channels')} onChange={(e) => sim.applyConfig({ channels: e.target.value })}>
            {field('channels').map((o) => (
              <option key={o} value={o}>
                {o} DI / {o} DO
              </option>
            ))}
          </select>
        </label>
        <span className="spacer" />
        <span
          className={`chip${bridge === 'up' ? ' t-ok' : bridge === 'down' ? ' t-error' : ''}`}
          title={bridge === 'down' ? sim.state.bridgeError : undefined}
        >
          {bridge === 'up'
            ? t('dio.bridge.ready', 'Local REST · Modbus · MQTT bridge ready')
            : bridge === 'down'
              ? t('dio.bridge.down2', 'Bridge offline · start remote-io-bridge.mjs')
              : t('dio.bridge.checking', 'Checking local bridge…')}
        </span>
        <button type="button" className="btn btn-sm" aria-expanded={settings} onClick={() => setSettings((v) => !v)}>
          ⚙ {t('dio.settings', 'Settings')}
        </button>
      </section>
      {/* Keyed on the inline selects so the form never shows them as unapplied. */}
      {settings && <ConfigPanel key={`${transport}:${sim.cfg('channels')}`} sim={sim} />}
    </>
  );
}

const addr = (kind: ChannelKind, i: number) => (kind === 'DI' ? String(10001 + i) : String(1 + i).padStart(5, '0'));

/** The Modbus view of the box: both bit tables, their words, the last frame. */
function ProcessImage({ sim }: { sim: DigitalIoSimulator }) {
  const t = useT();
  const st = sim.state;
  const n = st.inputs.length;
  const bits = (kind: ChannelKind, list: boolean[]) => (
    <div className={`dio-bits ${kind === 'DO' ? 'do' : ''}`}>
      {list.map((on, i) => (
        <button
          type="button"
          key={i}
          className={on ? 'on' : ''}
          aria-pressed={on}
          title={`${sim.channelName(kind, i)} · ${addr(kind, i)}`}
          onClick={() => sim.toggle(kind, i)}
        >
          <b>{on ? 1 : 0}</b>
          {addr(kind, i)}
        </button>
      ))}
    </div>
  );
  const last = sim.events.find((e) => e.transport)?.transport;
  return (
    <section className="panel dio-pi">
      <div className="panel-head">
        <span className="panel-title">{t('dio.pi', 'Process Image')}</span>
        <span className="chip">{t('dio.map', 'Modbus map')}</span>
        <span className="spacer" />
        <span className="chip">unit 1</span>
      </div>
      <div className="dio-pi-body">
        <div>
          <h4>
            {t('dio.di', 'Discrete inputs')} · FC02 <span className="muted">10001 – {10000 + n}</span>
            <b>{sim.wordOf(st.inputs)}</b>
          </h4>
          {bits('DI', st.inputs)}
        </div>
        <div>
          <h4>
            {t('dio.coils', 'Coils')} · FC01 / FC05 <span className="muted">00001 – {String(n).padStart(5, '0')}</span>
            <b>{sim.wordOf(st.outputs)}</b>
          </h4>
          {bits('DO', st.outputs)}
        </div>
        {sim.cfg('transport') === 'Modbus TCP' ? (
          <Frame adu={st.adu} sim={sim} />
        ) : (
          <div>
            <h4>
              {t('dio.last', 'Last frame')} <span className="muted">{last?.protocol ?? sim.cfg('transport')}</span>
            </h4>
            {last ? (
              <pre className="dio-pre">{last.detail}</pre>
            ) : (
              <p className="muted dio-empty">{t('dio.frame.empty', 'Switch a device: the frame it puts on the wire appears here.')}</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

type Part = { bytes: number[]; kind: number; text: string };

/** The ADU split into MBAP header and PDU fields, each with what it means. */
function split(adu: ModbusAdu, sim: DigitalIoSimulator): Part[] {
  const b = adu.bytes;
  const w = (i: number) => (b[i] << 8) | b[i + 1];
  const parts: Part[] = [
    { bytes: b.slice(0, 2), kind: 1, text: `Transaction id ${w(0)} · MBAP header` },
    { bytes: b.slice(2, 4), kind: 2, text: 'Protocol id — always 0 for Modbus' },
    { bytes: b.slice(4, 6), kind: 1, text: `Length — ${w(4)} bytes follow` },
    { bytes: b.slice(6, 7), kind: 3, text: `Unit id ${b[6]}` },
  ];
  const coils = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => sim.channelName('DO', from + i)).join(', ');
  if (adu.fc === 0x02) {
    parts.push(
      { bytes: [b[7]], kind: 4, text: 'Function 02 — read discrete inputs (reply)' },
      { bytes: [b[8]], kind: 5, text: `Byte count ${b[8]}` },
      { bytes: b.slice(9), kind: 6, text: 'Input status, DI01 = bit 0 of the first byte' },
    );
  } else if (adu.fc === 0x05) {
    parts.push(
      { bytes: [b[7]], kind: 4, text: 'Function 05 — write single coil' },
      { bytes: b.slice(8, 10), kind: 5, text: `Coil address ${w(8)} → ${coils(w(8), 1)} (${addr('DO', w(8))})` },
      { bytes: b.slice(10, 12), kind: 6, text: `Value ${b[10] ? 'ON' : 'OFF'} (FF 00 = ON, 00 00 = OFF)` },
    );
  } else {
    parts.push(
      { bytes: [b[7]], kind: 4, text: 'Function 15 — write multiple coils' },
      { bytes: b.slice(8, 10), kind: 5, text: `Start address ${w(8)}` },
      { bytes: b.slice(10, 12), kind: 5, text: `Quantity ${w(10)}` },
      { bytes: [b[12]], kind: 5, text: `Byte count ${b[12]}` },
      { bytes: b.slice(13), kind: 6, text: 'Coil values, DO01 = bit 0 of the first byte' },
    );
  }
  return parts;
}

const hex = (bytes: number[]) => bytes.map((v) => v.toString(16).toUpperCase().padStart(2, '0')).join(' ');

function Frame({ adu, sim }: { adu: ModbusAdu | null; sim: DigitalIoSimulator }) {
  const t = useT();
  if (!adu) {
    return (
      <div>
        <h4>{t('dio.last', 'Last frame')}</h4>
        <p className="muted dio-empty">{t('dio.frame.empty', 'Switch a device: the frame it puts on the wire appears here.')}</p>
      </div>
    );
  }
  const parts = split(adu, sim);
  return (
    <div>
      <h4>
        {t('dio.last', 'Last frame')} <span className="muted">{adu.note}</span>
        <b>
          {adu.bytes.length} {t('dio.bytes', 'bytes')}
        </b>
      </h4>
      <div className="dio-frame">
        {parts.map((p, i) => (
          <span key={i} className={`dio-k${p.kind}`}>
            {hex(p.bytes)}
          </span>
        ))}
      </div>
      <div className="dio-legend">
        {parts.map((p, i) => (
          <div key={i}>
            <i className={`dio-k${p.kind}`}>{hex(p.bytes)}</i>
            <span>{p.text}</span>
          </div>
        ))}
      </div>
      <p className="muted dio-note">
        {t('dio.frame.note', 'FC02 is the reply to the master polling the inputs; FC05 / FC15 are the master writing coils.')}
      </p>
    </div>
  );
}

const clock = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');

function Channels({ sim, kind }: { sim: DigitalIoSimulator; kind: ChannelKind }) {
  const t = useT();
  const st = sim.state;
  const list = kind === 'DI' ? st.inputs : st.outputs;
  const [comments, setComment] = useComments('shs.dio.comments');
  return (
    <section className="panel">
      <div className="panel-head">
        <span className="panel-title">{kind === 'DI' ? t('dio.inputs', 'Inputs') : t('dio.outputs', 'Outputs')}</span>
        <span className="chip">
          {list.filter(Boolean).length} / {list.length} ON
        </span>
      </div>
      <div className="dio-table-wrap">
        <table className="dio-table">
          <thead>
            <tr>
              <th>Ch</th>
              <th>{t('dio.addr', 'Address')}</th>
              <th>{t('dio.device', 'Field device')}</th>
              <th>{t('dio.comment', 'Comment')}</th>
              <th>{t('dio.state', 'State')}</th>
              <th>{t('dio.changes', 'Changes')}</th>
              <th>{t('dio.lastchange', 'Last change')}</th>
            </tr>
          </thead>
          <tbody>
            {list.map((on, i) => {
              const ch = sim.channelName(kind, i);
              return (
                <tr key={ch}>
                  <td className="mono">
                    <b>{ch}</b>
                  </td>
                  <td className="mono">{addr(kind, i)}</td>
                  <td>{kind === 'DI' ? inputDevice(i).name : outputName(i)}</td>
                  <td>
                    <input
                      className="dio-comment"
                      value={comments[ch] ?? ''}
                      placeholder={t('dio.comment.hint', 'add a comment')}
                      aria-label={`${ch} comment`}
                      onChange={(e) => setComment(ch, e.target.value)}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className={`dio-pill${on ? ` on ${kind.toLowerCase()}` : ''}`}
                      aria-pressed={on}
                      onClick={() => sim.toggle(kind, i)}
                    >
                      {on ? 'ON' : 'OFF'}
                    </button>
                  </td>
                  <td className="mono">{st.hits[kind][i]}</td>
                  <td className="mono">{clock(st.at[kind][i])}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
