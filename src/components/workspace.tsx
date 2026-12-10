import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnySimulator } from '../simulators/registry';
import { simulators } from '../simulators/registry';
import type { Config } from '../simulators/core/simulator';
import type { ConfigField, DeviceStatus, SimEvent, Tone } from '../simulators/core/types';
import { useSimulator } from '../lib/use-simulator';
import { href } from '../lib/router';
import { useT } from '../lib/i18n';
import { Icon } from './icon';
import { EventStream, PayloadInspector } from './event-stream';
import { Tour, markTourSeen, tourSeen } from './tour';
import { tourSteps } from './tour-steps';
import { HandheldWorkspace } from './handheld/handheld-device';
import { RfidHandheldSimulator } from '../simulators/rfid/rfid-handheld';
import { RfidReaderSimulator } from '../simulators/rfid/rfid-reader';
import { GateWorkspace } from './gate/gate-workspace';
import { McPlcSimulator } from '../simulators/plc/mc-plc';
import { PlcWorkspace } from './plc/plc-workspace';
import { NutrunnerSimulator } from '../simulators/nutrunner/nutrunner';
import { NutrunnerWorkspace } from './nutrunner/nr-workspace';
import { DigitalIoSimulator } from '../simulators/digital-io/digital-io';
import { DigitalIoWorkspace } from './dio/dio-workspace';
import { IotNodeSimulator } from '../simulators/iot-node/iot-node';
import { IotNodeWorkspace } from './iot-node/iot-workspace';
import { CameraSimulator } from '../simulators/camera/camera';
import { CameraWorkspace } from './camera/camera-workspace';
import { AmrSimulator } from '../simulators/amr/amr';
import { AmrWorkspace } from './amr/amr-workspace';

const STATUS_TONE: Record<DeviceStatus, Tone> = {
  OFFLINE: 'neutral',
  CONNECTED: 'ok',
  SIMULATING: 'active',
  ERROR: 'error',
};

/**
 * The workspace every device shares: status, configuration, controls, live
 * state, event stream, payload inspector and communication log. A new simulator
 * gets all of it for free by declaring config fields, actions and state rows.
 */
export function Workspace({ sim }: { sim: AnySimulator }) {
  useSimulator(sim);
  const t = useT();
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);

  // Follows the newest event until the user picks one to pin.
  const selected: SimEvent | null =
    sim.events.find((e) => e.seq === selectedSeq) ?? sim.events[0] ?? null;

  // A device whose values are all shown elsewhere returns no rows; then the
  // controls take the full width instead of leaving a hole beside them.
  const rows = sim.stateRows();

  // Until the configuration is applied the device is offline, so everything
  // below it is inert — a native disabled fieldset locks every control inside.
  const offline = sim.status === 'OFFLINE';

  // The tour opens by itself the first time a device is opened in this browser.
  const [touring, setTouring] = useState(false);
  useEffect(() => {
    if (tourSeen(sim.meta.id)) return;
    const h = setTimeout(() => setTouring(true), 800);
    return () => clearTimeout(h);
  }, [sim]);
  const closeTour = useCallback(() => {
    markTourSeen(sim.meta.id);
    setTouring(false);
  }, [sim]);

  return (
    <>
      <header className="ws-head">
        <div style={{ minWidth: 0 }}>
          <h1>{sim.meta.name}</h1>
          <p className="muted" style={{ fontSize: 13 }}>
            {t(`sim.${sim.meta.id}.tagline`, sim.meta.tagline)}
          </p>
        </div>
        <div className="spacer" style={{ marginLeft: 'auto' }} />
        <div className="meta">
          {sim.meta.protocols.map((p) => (
            <span key={p} className="chip">
              {p}
            </span>
          ))}
          <span className={`status t-${STATUS_TONE[sim.status]}`}>
            <span className="dot" />
            {sim.status}
          </span>
          <button type="button" className="btn btn-sm tour-btn" onClick={() => setTouring(true)}>
            <Icon name="help" size={14} /> {t('tour.replay', 'Tour')}
          </button>
        </div>
      </header>
      {touring && (
        <Tour
          steps={tourSteps(sim.meta.id, sim.meta.name, t)}
          onClose={closeTour}
        />
      )}

      <nav className="device-switcher" aria-label={t('ws.switch', 'Switch device')}>
        {simulators.map((s) => (
          <a
            key={s.meta.id}
            className="device-tab"
            href={href(`/simulators/${s.meta.id}`)}
            aria-current={s.meta.id === sim.meta.id ? 'page' : undefined}
          >
            <span className={`mini-dot ${s.status === 'SIMULATING' ? 't-active' : ''}`} />
            {s.meta.name}
          </a>
        ))}
        <a className="device-tab" href={href('/simulators')}>
          <Icon name="grid" size={14} />
          {t('ws.all', 'All simulators')}
        </a>
      </nav>

      {sim instanceof RfidHandheldSimulator ? (
        // The handheld is driven from the device itself: its settings, controls
        // and results live on the screen, as on the real APK.
        <HandheldWorkspace sim={sim} />
      ) : sim instanceof RfidReaderSimulator ? (
        // The gate is a scene too: a portal, a forklift and its load.
        <GateWorkspace sim={sim} />
      ) : sim instanceof McPlcSimulator ? (
        // The PLC is a cabinet with a rack in it, and the engineer's tools below.
        <PlcWorkspace sim={sim} />
      ) : sim instanceof NutrunnerSimulator ? (
        // The nutrunner is a tightening station with its live curve.
        <NutrunnerWorkspace sim={sim} />
      ) : sim instanceof DigitalIoSimulator ? (
        // The I/O box with its sensors and loads wired to it.
        <DigitalIoWorkspace sim={sim} />
      ) : sim instanceof IotNodeSimulator ? (
        // The IoT Node: a client that pushes telemetry and waits for the ACK.
        <IotNodeWorkspace sim={sim} />
      ) : sim instanceof CameraSimulator ? (
        // The camera: a scenario video served as MJPEG, and the verdicts scored.
        <CameraWorkspace sim={sim} />
      ) : sim instanceof AmrSimulator ? (
        // The AMR: the floor, the robot on it, its missions — over a provisional API.
        <AmrWorkspace sim={sim} />
      ) : (
      <>
      <ConfigPanel key={sim.meta.id} sim={sim} />

      {offline && (
        <p className="locked-note">
          <Icon name="lock" size={14} />
          {t(
            'ws.locked',
            'Device is offline. Apply the configuration above to bring it online — the controls below unlock once you do.',
          )}
        </p>
      )}

      <fieldset className={`ws-locked${offline ? ' is-locked' : ''}`} disabled={offline}>
      <div className={`ws-row${rows.length ? ' controls-state' : ''}`}>
        <section className="panel" data-tour="controls">
          <div className="panel-head">
            <span className="panel-title">{t('ws.controls', 'Device Controls')}</span>
            {!rows.length && (
              <>
                <div className="spacer" />
                <span className={`status t-${STATUS_TONE[sim.status]}`}>
                  <span className="dot" />
                  {sim.status}
                </span>
                <span className="chip">
                  {sim.events.length} {t('unit.events', 'events')}
                </span>
              </>
            )}
          </div>
          <div className={`panel-body controls${rows.length ? '' : ' controls-row'}`}>
            {sim.actions.map((a) => {
              const { active, disabled } = sim.actionState(a.id);
              const tone = a.tone === 'primary' ? 'btn-primary' : a.tone === 'danger' ? 'btn-danger' : '';
              return (
                <div className="control" key={a.id}>
                  <button
                    type="button"
                    className={`btn ${active ? 'btn-running' : tone}`}
                    onClick={() => sim.run(a.id)}
                    disabled={disabled}
                    aria-busy={active || undefined}
                  >
                    {active ? (
                      <span className="dot" />
                    ) : (
                      <Icon name={a.tone === 'primary' ? 'bolt' : 'arrow'} size={14} />
                    )}
                    {active && a.activeLabel ? a.activeLabel : a.label}
                  </button>
                  {a.hint && <span className="hint">{a.hint}</span>}
                </div>
              );
            })}
          </div>
        </section>

        {rows.length > 0 && (
          <section className="panel">
            <div className="panel-head">
              <span className="panel-title">{t('ws.state', 'Live Device State')}</span>
              <div className="spacer" />
              <span className="chip">
                {sim.events.length} {t('unit.events', 'events')}
              </span>
            </div>
            <table className="state-table">
              <tbody>
                {rows.map((row) => (
                  <tr key={row.label}>
                    <th scope="row">{row.label}</th>
                    <td className={`${row.mono ? 'mono ' : ''}${row.tone ? `t-${row.tone}` : ''}`}>
                      {row.value}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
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
      </fieldset>
      </>
      )}
    </>
  );
}

/** Declarative config form — rendered from the simulator's field schema. */
export function ConfigPanel({ sim }: { sim: AnySimulator }) {
  const t = useT();
  const [form, setForm] = useState<Config>(() => ({ ...sim.config }));
  const dirty = JSON.stringify(form) !== JSON.stringify(sim.config);

  const set = (key: string, value: string | boolean) => setForm((f) => ({ ...f, [key]: value }));

  return (
    <section className="panel" style={{ marginBottom: 12 }} data-tour="config">
      <div className="panel-head">
        <span className="panel-title">{t('ws.config', 'Device Configuration')}</span>
        <div className="spacer" />
        {dirty && <span className="chip t-warn">{t('ws.config.dirty', 'unapplied changes')}</span>}
      </div>
      <div className="panel-body">
        <div className="fields">
          {sim.configFields
            .filter((f) => !f.visibleWhen || form[f.visibleWhen.key] === f.visibleWhen.equals)
            .map((f) => {
              const forced = f.forcedWhen && form[f.forcedWhen.key] === f.forcedWhen.equals;
              return (
                <Field
                  key={f.key}
                  sim={sim}
                  field={f}
                  value={forced ? f.forcedWhen!.value : form[f.key]}
                  forced={forced}
                  onChange={set}
                />
              );
            })}
        </div>
        <div className="field-row-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              sim.applyConfig(form);
              // Re-read what the device accepted: the form then shows the
              // coerced and clamped values, and "unapplied changes" clears
              // instead of sticking because "2" !== 2.
              setForm({ ...sim.config });
            }}
            disabled={!dirty && sim.status !== 'OFFLINE'}
          >
            {t('ws.config.apply', 'Apply Configuration')}
          </button>
          <button type="button" className="btn" onClick={() => setForm(sim.defaultConfig())}>
            {t('ws.config.defaults', 'Restore Defaults')}
          </button>
          <span className="muted" style={{ fontSize: 12.5 }}>
            {sim.status === 'OFFLINE'
              ? t('ws.config.offline', 'Applying configuration brings the device online.')
              : t('ws.config.online', 'Values are validated by the device before they take effect.')}
          </span>
        </div>
      </div>
    </section>
  );
}

function Field({
  sim,
  field,
  value,
  forced,
  onChange,
}: {
  sim: AnySimulator;
  field: ConfigField;
  value: string | number | boolean | undefined;
  /** Another field is driving this one; show the value but refuse edits. */
  forced?: boolean;
  onChange: (key: string, value: string | boolean) => void;
}) {
  const t = useT();
  const id = `${sim.meta.id}-${field.key}`;
  const cls = field.mono ? 'mono-input' : undefined;
  const v = typeof value === 'boolean' ? '' : String(value ?? '');
  return (
    <div className={`field${field.type === 'textarea' ? ' wide' : ''}`}>
      <label htmlFor={id}>{field.label}</label>
      {field.type === 'select' ? (
        <select id={id} className={cls} value={v} onChange={(e) => onChange(field.key, e.target.value)}>
          {field.options?.map((o) => (
            <option key={o} value={o}>
              {field.optionLabels?.[o] ?? o}
            </option>
          ))}
        </select>
      ) : field.type === 'combo' ? (
        <ComboInput
          id={id}
          className={cls}
          value={v}
          options={field.options ?? []}
          labels={field.optionLabels}
          placeholder={field.placeholder}
          onChange={(next) => onChange(field.key, next)}
        />
      ) : field.type === 'switch' ? (
        <div className="segmented" role="group" aria-label={field.label}>
          {field.options?.map((o) => (
            <button
              key={o}
              type="button"
              aria-pressed={v === o}
              onClick={() => onChange(field.key, o)}
            >
              {o}
            </button>
          ))}
        </div>
      ) : field.type === 'checkbox' ? (
        <label className={`checkfield${forced ? ' is-forced' : ''}`}>
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            disabled={forced}
            onChange={(e) => onChange(field.key, e.target.checked)}
          />
          {value === true ? t('field.on', 'Enabled') : t('field.off', 'Disabled')}
        </label>
      ) : field.type === 'textarea' ? (
        <textarea id={id} className={cls} value={v} onChange={(e) => onChange(field.key, e.target.value)} />
      ) : field.readonly ? (
        <input id={id} className={`${cls ?? ''} readonly-input`.trim()} value={v} readOnly tabIndex={-1} />
      ) : (
        <input
          id={id}
          className={cls}
          type={field.type === 'number' ? 'number' : 'text'}
          inputMode={field.type === 'number' ? 'decimal' : undefined}
          min={field.min}
          max={field.max}
          step={field.step}
          placeholder={field.placeholder}
          value={v}
          onChange={(e) => onChange(field.key, e.target.value)}
        />
      )}
      {field.hint && <span className="hint">{field.hint}</span>}
    </div>
  );
}

/** Only the events that put something on the wire. */
export function CommunicationLog({ events }: { events: SimEvent[] }) {
  const t = useT();
  const frames = events.filter((e) => e.transport).slice(0, 40);
  return (
    <section className="panel" data-tour="comm">
      <div className="panel-head">
        <span className="panel-title">{t('ws.comm', 'Communication Log')}</span>
        <div className="spacer" />
        <span className="chip">
          {frames.length} {t('unit.frames', 'frames')}
        </span>
      </div>
      {frames.length === 0 ? (
        <p className="empty">
          {t(
            'ws.comm.empty',
            'No traffic yet. Actions that would reach a backend appear here with their protocol.',
          )}
        </p>
      ) : (
        <div className="scroll-x">
          <table className="def-table" style={{ border: 0, margin: 0 }}>
            <thead>
              <tr>
                <th style={{ width: 90 }}>{t('ws.comm.time', 'Time')}</th>
                <th style={{ width: 120 }}>{t('ws.comm.protocol', 'Protocol')}</th>
                <th style={{ width: 90 }}>{t('ws.comm.direction', 'Direction')}</th>
                <th>{t('ws.comm.frame', 'Frame')}</th>
                <th style={{ width: 150 }}>{t('ws.comm.result', 'Result')}</th>
              </tr>
            </thead>
            <tbody>
              {frames.map((e) => (
                <tr key={e.seq}>
                  <td className="mono">{e.timestamp.slice(11, 19)}</td>
                  <td className="mono">{e.transport!.protocol}</td>
                  <td className="mono muted">{e.transport!.direction}</td>
                  <td className="mono">{e.transport!.summary}</td>
                  <td className="mono">
                    {e.transport!.response ? (
                      e.transport!.response.ok ? (
                        <span className="t-ok">
                          {e.transport!.response.status} {e.transport!.response.statusText}
                        </span>
                      ) : (
                        <span className="t-error">
                          {e.transport!.response.status || t('ws.comm.blocked', 'blocked')}
                        </span>
                      )
                    ) : e.transport!.live ? (
                      <span className="t-ok">{t('ws.comm.live', 'live')}</span>
                    ) : (
                      <span className="muted">{t('ws.comm.generated', 'generated')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="panel-note">
        {t(
          'ws.comm.note',
          'REST requests are sent to the configured endpoint, MC Protocol frames show real PLC bridge traffic, and Remote I/O records real Modbus TCP and MQTT client traffic through its local bridge. Open Protocol telegrams and raw TCP frames are generated for inspection. Select an event above to read the full frame.',
        )}
      </p>
    </section>
  );
}

/**
 * Type anything, or pick from the known list.
 *
 * The native `<input list>` hides its options behind a barely-visible affordance,
 * so the list gets an explicit toggle — the values are the point.
 */
function ComboInput({
  id,
  value,
  options,
  labels,
  className,
  placeholder,
  onChange,
}: {
  id: string;
  value: string;
  options: string[];
  labels?: Record<string, string>;
  className?: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  /** null while browsing the whole list; a string while searching it. */
  const [query, setQuery] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    setQuery(null);
  };

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Typing searches the list: anything holding the text, with the entries that
  // start with it first, so "T" leads with T1B and "WR" with WR01.
  const q = (query ?? '').trim().toLowerCase();
  const matches = q
    ? options
        .filter((o) => `${o} ${labels?.[o] ?? ''}`.toLowerCase().includes(q))
        .sort((a, b) => Number(b.toLowerCase().startsWith(q)) - Number(a.toLowerCase().startsWith(q)))
    : options;

  return (
    <div className="combo" ref={root}>
      <input
        id={id}
        className={className}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        onChange={(e) => {
          onChange(e.target.value);
          if (options.length) {
            setQuery(e.target.value);
            setOpen(true);
          }
        }}
      />
      {options.length > 0 && (
        <button
          type="button"
          className="combo-toggle"
          aria-label={t('combo.options', 'Show options')}
          aria-expanded={open}
          tabIndex={-1}
          onClick={() => {
            // The arrow means "show me everything": while a search is narrowing
            // the list it widens it back instead of closing what you opened.
            if (open && query !== null) {
              setQuery(null);
              return;
            }
            setQuery(null);
            setOpen((v) => !v);
          }}
        >
          <Icon name="caret" size={14} />
        </button>
      )}
      {open && (
        <ul className="combo-list" role="listbox">
          {matches.length === 0 ? (
            <li className="combo-empty">{t('combo.nomatch', 'No match — the value is still yours to type')}</li>
          ) : (
            matches.map((o) => (
              <li key={o}>
                <button
                  type="button"
                  role="option"
                  aria-selected={o === value}
                  title={labels?.[o] ?? o}
                  onClick={() => {
                    onChange(o);
                    close();
                  }}
                >
                  {labels?.[o] ?? o}
                </button>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
