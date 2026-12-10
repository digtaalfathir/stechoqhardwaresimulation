import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEMO_NAME, FPS_CHOICES, NEUTRAL, RESOLUTIONS, type CameraSimulator, type Conditions, type Resolution } from '../../simulators/camera/camera';
import {
  DEMO_SIDECAR,
  keyAt,
  resultsCsv,
  resultsJson,
  summaryCsv,
  tally,
  topConfidence,
  type ScoredResult,
} from '../../simulators/camera/vision';
import type { SimEvent } from '../../simulators/core/types';
import { useSimulator } from '../../lib/use-simulator';
import { useT, type Translate } from '../../lib/i18n';
import { CopyButton } from '../copy-button';
import { EventStream, PayloadInspector } from '../event-stream';
import { CommunicationLog, ConfigPanel } from '../workspace';
import { DemoClip, VideoClip, getPump, type Pump } from './pump';
import './camera.css';

/**
 * The Camera (Webcam) workspace: what the program sees and how its verdicts
 * score, side by side; below, the video and its key, the stream and its
 * conditions, the dataset, every result, and how to connect a program.
 */
export function CameraWorkspace({ sim }: { sim: CameraSimulator }) {
  useSimulator(sim);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const selected: SimEvent | null = sim.events.find((e) => e.seq === selectedSeq) ?? sim.events[0] ?? null;

  // The camera is on as soon as the workspace opens.
  useEffect(() => {
    if (sim.status === 'OFFLINE') sim.applyConfig({});
  }, [sim]);
  const pump = useMemo(() => getPump(sim), [sim]);
  const resultsOnly = sim.state.bridge === 'up' && sim.state.mode === 'results-only';

  return (
    <>
      <StatusBar sim={sim} pump={pump} />
      <div className="cam-top">
        {resultsOnly ? <RealWebcam sim={sim} /> : <Viewer sim={sim} pump={pump} />}
        <Dashboard sim={sim} />
      </div>
      {!resultsOnly && (
        <div className="cam-mid">
          <div className="cam-col">
            <Source sim={sim} pump={pump} />
            <Dataset sim={sim} pump={pump} />
          </div>
          <Stream sim={sim} />
        </div>
      )}
      <Results sim={sim} />
      <Guide />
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

/** Re-renders every `ms` — for the playhead, which moves without the device changing. */
function useTicker(ms: number) {
  const [, setN] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setN((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

const varied = (c: Conditions) => (Object.keys(NEUTRAL) as (keyof Conditions)[]).some((k) => c[k] !== NEUTRAL[k]);

function StatusBar({ sim, pump }: { sim: CameraSimulator; pump: Pump }) {
  const t = useT();
  const [settings, setSettings] = useState(false);
  const st = sim.state;
  const up = st.bridge === 'up';
  return (
    <>
      <section className="panel cam-status">
        <span className={`cam-dot ${up && (st.mode === 'results-only' || st.clients) ? 'on' : 'off'}`} />
        {st.mode === 'results-only' && up ? (
          <span className="cam-kv">
            <b>{t('cam.realcam', 'Real webcam — the bridge runs with --results-only')}</b>
          </span>
        ) : (
          <>
            <span className="cam-kv">
              <span className="muted">{t('cam.source', 'Source')}</span> <b>{st.sourceName === DEMO_NAME ? t('cam.demo', 'Demo: dolly wheels') : st.sourceName}</b>
            </span>
            <span className="cam-kv">
              <span className="muted">{t('cam.stream', 'Stream')}</span> <b>{st.resolution.replace('x', '×')} @ {st.fps} fps</b>
            </span>
            <span className="cam-kv" title={t('cam.sent.hint', 'New frames reaching the bridge each second. A slow machine sends fewer; the stream keeps its rate by repeating the last frame.')}>
              <span className="muted">{t('cam.sent', 'New frames/s')}</span> <b>{up ? pump.rate() : '—'}</b>
            </span>
            <span className="cam-kv">
              <span className="muted">{t('cam.reading', 'Programs reading')}</span> <b>{up ? st.clients : '—'}</b>
            </span>
            <span className="chip">{t('cam.notlive', 'A video, not a live camera')}</span>
            {varied(st.cond) && <span className="chip t-warn">{t('cam.varied', 'Conditions varied')}</span>}
          </>
        )}
        <span className="spacer" />
        <span className={`chip${up ? ' t-ok' : st.bridge === 'down' ? ' t-error' : ''}`}>
          {up ? t('cam.bridge.up', 'Bridge ready') : st.bridge === 'down' ? t('cam.bridge.down', 'Bridge offline') : t('cam.bridge.checking', 'Looking for the bridge…')}
        </span>
        <button type="button" className="btn btn-sm" aria-expanded={settings} onClick={() => setSettings((v) => !v)}>
          ⚙ {t('cam.settings', 'Settings')}
        </button>
      </section>
      {settings && <ConfigPanel key={sim.meta.id} sim={sim} />}
      {st.bridge === 'down' && <StartBridge />}
    </>
  );
}

const BRIDGE_FILE = 'camera-bridge.mjs';

function bridgeCommands(t: Translate, extra = ''): [string, string][] {
  const file = new URL(BRIDGE_FILE, location.href.split('#')[0]).href;
  return [
    ['Linux / macOS / CMD', `curl -fsSL ${file} -o ${BRIDGE_FILE} && node ${BRIDGE_FILE}${extra}`],
    ['PowerShell', `irm ${file} -OutFile ${BRIDGE_FILE}; node ${BRIDGE_FILE}${extra}`],
    [t('cam.start.repo', 'In this repository'), `npm run camera-bridge${extra ? ` --${extra}` : ''}`],
  ];
}

function Commands({ lines }: { lines: [string, string][] }) {
  return (
    <>
      {lines.map(([label, command]) => (
        <div key={label} className="cam-cmd">
          <span className="muted">{label}</span>
          <code>{command}</code>
          <CopyButton text={command} />
        </div>
      ))}
    </>
  );
}

function StartBridge() {
  const t = useT();
  return (
    <section className="panel cam-start">
      <h3>{t('cam.start.title', 'Start the camera bridge')}</h3>
      <p>
        {t(
          'cam.start.note',
          'A page cannot serve a video stream, so a small bridge does: it serves these frames as MJPEG on 127.0.0.1:8203 for cv2.VideoCapture, and collects your program’s results. One file, Node 20+ only. Snapshots go to ./dataset beside it.',
        )}
      </p>
      <Commands lines={bridgeCommands(t)} />
    </section>
  );
}

// --- the picture --------------------------------------------------------------------------------------

const CONTROLS_H = 92;

function Viewer({ sim, pump }: { sim: CameraSimulator; pump: Pump }) {
  const t = useT();
  useTicker(100);
  const st = sim.state;
  const [w, h] = sim.size();
  const wrap = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  // The pump's own canvas is shown — it is the frame the program receives.
  useLayoutEffect(() => {
    const el = host.current!;
    pump.canvas.className = 'cam-frame';
    el.prepend(pump.canvas);
    return () => pump.canvas.remove();
  }, [pump]);

  // Fit the picture to the width and to what is left of the window.
  useLayoutEffect(() => {
    const el = wrap.current!;
    const fit = () => {
      const top = el.getBoundingClientRect().top;
      const room = window.innerHeight - Math.min(Math.max(top, 0), 0.45 * window.innerHeight) - 16 - CONTROLS_H;
      const bw = Math.min(el.clientWidth, Math.max(220, room) * (w / h));
      setBox({ w: Math.floor(bw), h: Math.floor((bw * h) / w) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [w, h]);

  // Boxes of the latest result, in the program's pixels, on top of the picture.
  const last = st.results[st.results.length - 1];
  useEffect(() => {
    const c = overlay.current;
    if (!c) return;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);
    if (!last) return;
    const fresh = Date.now() - Date.parse(last.receivedAt) < 1500;
    const color = last.body.result === 'NG' ? '#ff4d4f' : '#2fd17a';
    ctx.globalAlpha = fresh ? 1 : 0.45;
    ctx.lineWidth = Math.max(2, h / 240);
    ctx.font = `600 ${Math.round(h / 34)}px sans-serif`;
    for (const d of last.body.detections) {
      const [x, y, bw, bh] = d.box;
      ctx.strokeStyle = color;
      ctx.strokeRect(x, y, bw, bh);
      const label = `${d.class} ${d.confidence.toFixed(2)}`;
      const tw = ctx.measureText(label).width + 10;
      const lh = Math.round(h / 26);
      ctx.fillStyle = color;
      ctx.fillRect(x, Math.max(0, y - lh), tw, lh);
      ctx.fillStyle = '#0b0d10';
      ctx.fillText(label, x + 5, Math.max(0, y - lh) + lh * 0.78);
    }
  });

  const clip = pump.clip;
  const dur = clip.duration();
  const now = pump.shownTime;
  const key = keyAt(st.sidecar, now);
  const segs = st.sidecar?.segments ?? [];
  return (
    <section className="panel cam-view" ref={wrap}>
      <div className="cam-stage" style={{ width: box.w, height: box.h }} ref={host}>
        <canvas className="cam-overlay" ref={overlay} />
        {st.bridge === 'up' && st.clients === 0 && <span className="cam-hint">{t('cam.noreader', 'No program is reading /stream yet')}</span>}
      </div>
      <div className="cam-timeline">
        <div className="cam-segs" aria-hidden>
          {dur > 0 &&
            segs.map((s) => (
              <span
                key={s.from}
                className={`cam-seg ${s.label}`}
                style={{ left: `${(s.from / dur) * 100}%`, width: `${(Math.min(s.to, dur) - s.from) / dur * 100}%` }}
                title={`${s.from}–${s.to} s ${s.label}`}
              />
            ))}
        </div>
        <input
          type="range"
          min={0}
          max={dur || 1}
          step={0.01}
          value={Math.min(now, dur || 1)}
          aria-label={t('cam.seek', 'Position')}
          onChange={(e) => clip.seek(Number(e.target.value))}
        />
      </div>
      <div className="cam-controls">
        <button type="button" className="btn btn-sm btn-primary" onClick={() => (clip.playing() ? clip.pause() : clip.play())}>
          {clip.playing() ? `❚❚ ${t('cam.pause', 'Pause')}` : `▶ ${t('cam.play', 'Play')}`}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          title={t('cam.step.hint', 'Pause and move one frame forward')}
          onClick={() => {
            clip.pause();
            clip.seek(clip.time() + 1 / st.fps);
          }}
        >
          {t('cam.step', '+1 frame')}
        </button>
        <label className="cam-check">
          <input type="checkbox" checked={clip.loop} onChange={(e) => (clip.loop = e.target.checked)} />
          {t('cam.loop', 'Loop')}
        </label>
        <label className="cam-check">
          {t('cam.speed', 'Speed')}
          <select value={clip.rate} onChange={(e) => (clip.rate = Number(e.target.value))}>
            {[0.25, 0.5, 1, 2].map((r) => (
              <option key={r} value={r}>
                ×{r}
              </option>
            ))}
          </select>
        </label>
        <span className="cam-time">
          {now.toFixed(2)} / {dur.toFixed(2)} s
        </span>
        <span className="spacer" />
        <span className={`cam-key ${key?.label ?? 'none'}`}>
          {t('cam.key', 'Key')}: {key ? key.label : t('cam.nokey', 'none')}
        </span>
      </div>
    </section>
  );
}

function RealWebcam({ sim }: { sim: CameraSimulator }) {
  const t = useT();
  const last = sim.state.results[sim.state.results.length - 1];
  return (
    <section className="panel cam-real">
      <h3>{t('cam.real.title', 'Practice bench: a real webcam')}</h3>
      <p>
        {t(
          'cam.real.note',
          'The bridge was started with --results-only: your program reads the USB webcam (source 0) and POSTs its results here. There is no video, so nothing is keyed — the dashboard counts OK and NG and drives the stack light.',
        )}
      </p>
      {last ? (
        <pre className="cam-last">{JSON.stringify(last.body)}</pre>
      ) : (
        <p className="muted">{t('cam.real.wait', 'Waiting for the first result…')}</p>
      )}
    </section>
  );
}

// --- the dashboard -------------------------------------------------------------------------------------

function download(name: string, text: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function verdict(r: ScoredResult): 'hit' | 'missed' | 'false' | 'none' {
  if (r.key === null) return 'none';
  if (r.key === r.body.result) return 'hit';
  return r.key === 'NG' ? 'missed' : 'false';
}

function verdictText(t: Translate, v: ReturnType<typeof verdict>) {
  return v === 'hit'
    ? t('cam.v.hit', 'correct')
    : v === 'missed'
      ? t('cam.v.missed', 'missed defect')
      : v === 'false'
        ? t('cam.v.false', 'false alarm')
        : t('cam.v.none', 'no key');
}

function beep() {
  try {
    const ac = new AudioContext();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.frequency.value = 2400;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ac.destination);
    osc.start();
    osc.stop(ac.currentTime + 0.25);
    osc.onended = () => void ac.close();
  } catch {
    /* no audio: the light still shows it */
  }
}

function Dashboard({ sim }: { sim: CameraSimulator }) {
  const t = useT();
  const st = sim.state;
  const tl = tally(st.results);
  const last = st.results[st.results.length - 1];
  const [sound, setSound] = useState(false);
  const buzzing = !!last && last.body.result === 'NG' && Date.now() - Date.parse(last.receivedAt) < 1500;
  const lastId = last?.id;
  useEffect(() => {
    if (sound && last?.body.result === 'NG') beep();
    // Once per new result.
  }, [lastId]);
  const lamp = last ? last.body.result : null;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const counters: [string, number, string][] = [
    [t('cam.c.inspected', 'Inspected'), tl.inspected, ''],
    ['OK', tl.ok, 'ok'],
    ['NG', tl.ng, 'ng'],
    [t('cam.c.missed', 'Missed defects'), tl.missed, tl.missed ? 'bad' : ''],
    [t('cam.c.false', 'False alarms'), tl.falseAlarm, tl.falseAlarm ? 'warn' : ''],
  ];
  return (
    <section className="panel cam-dash">
      <div className="panel-head">
        <span className="panel-title">{t('cam.dash', 'Dashboard')}</span>
        <span className="spacer" />
        <label className="cam-check">
          <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} />
          {t('cam.sound', 'Buzzer sound')}
        </label>
      </div>
      <div className="cam-dash-body">
        <div className="cam-tower" aria-label={lamp ?? 'idle'}>
          <svg viewBox="0 0 60 150" width="44" height="110">
            <rect x="27" y="120" width="6" height="22" fill="#5b636c" />
            <rect x="14" y="140" width="32" height="8" rx="2" fill="#3a4048" />
            <rect x="16" y="8" width="28" height="36" rx="4" className={`lamp red${lamp === 'NG' ? ' on' : ''}`} />
            <rect x="16" y="46" width="28" height="36" rx="4" className="lamp amber" />
            <rect x="16" y="84" width="28" height="36" rx="4" className={`lamp green${lamp === 'OK' ? ' on' : ''}`} />
          </svg>
          <span className={`cam-buzzer${buzzing ? ' on' : ''}`}>{buzzing ? '🔊' : '🔈'} {t('cam.buzzer', 'Buzzer')}</span>
        </div>
        <div className="cam-counters">
          {counters.map(([label, n, tone]) => (
            <div key={label} className={`cam-counter ${tone}`}>
              <span>{label}</span>
              <b>{n}</b>
            </div>
          ))}
        </div>
      </div>
      <div className="scroll-x">
        <table className="cam-2x2">
          <thead>
            <tr>
              <th>{t('cam.t.keyres', 'Key \\ result')}</th>
              <th>OK</th>
              <th>NG</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th>OK</th>
              <td className="good">{tl.okOk}</td>
              <td className={tl.falseAlarm ? 'warn' : ''} title={t('cam.c.false', 'False alarms')}>
                {tl.falseAlarm}
              </td>
            </tr>
            <tr>
              <th>NG</th>
              <td className={tl.missed ? 'bad' : ''} title={t('cam.c.missed', 'Missed defects')}>
                {tl.missed}
              </td>
              <td className="good">{tl.ngNg}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="cam-note">
        {t('cam.unkeyed', 'Without a key (no sidecar segment at that time)')}: <b>{tl.unkeyed}</b>
        {st.rejected > 0 && (
          <>
            {' · '}
            <span className="cam-bad">
              {t('cam.rejected', 'Refused (400)')}: {st.rejected}
            </span>
          </>
        )}
      </p>
      {st.lastRejection && <p className="cam-note cam-bad">{st.lastRejection}</p>}
      {last && (
        <p className="cam-note">
          {t('cam.last', 'Last')}: frame <b>{last.body.frame_id}</b> · <b>{last.body.result}</b>
          {last.videoTime !== null && ` @ ${last.videoTime.toFixed(2)} s`}
          {last.key && (
            <>
              {' · '}
              <span className={`cam-pill ${verdict(last)}`}>{verdictText(t, verdict(last))}</span>
            </>
          )}
        </p>
      )}
      <div className="cam-actions">
        <button type="button" className="btn btn-sm" disabled={!st.results.length} onClick={() => download(`camera-results-${stamp}.csv`, resultsCsv(st.results), 'text/csv')}>
          {t('cam.export.csv', 'Results CSV')}
        </button>
        <button type="button" className="btn btn-sm" disabled={!st.results.length} onClick={() => download(`camera-2x2-${stamp}.csv`, summaryCsv(tl), 'text/csv')}>
          {t('cam.export.2x2', '2×2 CSV')}
        </button>
        <button type="button" className="btn btn-sm" disabled={!st.results.length} onClick={() => download(`camera-results-${stamp}.json`, resultsJson(st.results), 'application/json')}>
          JSON
        </button>
        <span className="spacer" />
        <button type="button" className="btn btn-sm btn-danger" disabled={!st.results.length && !st.rejected} onClick={() => sim.run('clear-results')}>
          {t('cam.clear', 'Clear')}
        </button>
      </div>
    </section>
  );
}

// --- video, key, stream, dataset ----------------------------------------------------------------------------

function Source({ sim, pump }: { sim: CameraSimulator; pump: Pump }) {
  const t = useT();
  const st = sim.state;
  const demo = st.sourceName === DEMO_NAME;
  const segs = st.sidecar?.segments ?? [];
  return (
    <section className="panel cam-source">
      <div className="panel-head">
        <span className="panel-title">{t('cam.video', 'Video and answer key')}</span>
      </div>
      <div className="cam-body">
        <div className="cam-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={demo}
            onClick={() => {
              pump.setClip(new DemoClip());
              sim.setSource(DEMO_NAME, DEMO_SIDECAR, 'demo.sidecar.json');
            }}
          >
            {t('cam.usedemo', 'Demo clip')}
          </button>
          <label className="btn btn-sm cam-file">
            {t('cam.openvideo', 'Open a video…')}
            <input
              type="file"
              accept="video/*"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                pump.setClip(new VideoClip(f.name, URL.createObjectURL(f)));
                sim.setSource(f.name, null, null);
              }}
            />
          </label>
          <label className="btn btn-sm cam-file">
            {t('cam.opensidecar', 'Load its sidecar…')}
            <input
              type="file"
              accept=".json,application/json"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) sim.loadSidecar(f.name, await f.text());
              }}
            />
          </label>
          <button type="button" className="btn btn-sm" onClick={() => download('demo.sidecar.json', JSON.stringify(DEMO_SIDECAR, null, 2) + '\n', 'application/json')}>
            {t('cam.dlsidecar', 'Demo sidecar')}
          </button>
        </div>
        <p className="cam-note">
          {t('cam.keyfile', 'Answer key')}: <b>{st.sidecarName ?? t('cam.nokeyfile', 'none — results are counted, not scored')}</b>
          {st.sidecar && ` · ${segs.length} ${t('cam.segments', 'segments')}`}
        </p>
        {st.sidecarErrors.map((e) => (
          <p key={e} className="cam-note cam-bad">
            {e}
          </p>
        ))}
        {segs.length > 0 && (
          <div className="cam-seglist">
            {segs.map((s) => (
              <span key={s.from} className={`cam-pill ${s.label === 'OK' ? 'hit' : 'missed'}`}>
                {s.from}–{s.to} s {s.label}
              </span>
            ))}
          </div>
        )}
        <p className="cam-note muted">
          {t(
            'cam.sidecar.note',
            'A sidecar keys a video: {"segments":[{"from":0.0,"to":2.5,"label":"OK","classes":["roda"]}]} — "from" inclusive, "to" exclusive, label OK or NG.',
          )}
        </p>
      </div>
    </section>
  );
}

const SLIDERS: [keyof Conditions, string, string, number, number, number][] = [
  ['brightness', 'cam.cond.brightness', 'Brightness %', -100, 100, 5],
  ['blur', 'cam.cond.blur', 'Blur px', 0, 10, 0.5],
  ['noise', 'cam.cond.noise', 'Noise %', 0, 100, 5],
  ['shiftX', 'cam.cond.shiftx', 'Shift → %', -25, 25, 1],
  ['shiftY', 'cam.cond.shifty', 'Shift ↓ %', -25, 25, 1],
];

function Stream({ sim }: { sim: CameraSimulator }) {
  const t = useT();
  const st = sim.state;
  return (
    <section className="panel cam-streampanel">
      <div className="panel-head">
        <span className="panel-title">{t('cam.streamcond', 'Stream and conditions')}</span>
      </div>
      <div className="cam-body">
        <div className="cam-row">
          <div className="segmented" role="group" aria-label={t('cam.resolution', 'Resolution')}>
            {RESOLUTIONS.map((r: Resolution) => (
              <button key={r} type="button" aria-pressed={st.resolution === r} onClick={() => sim.setStream(r, st.fps)}>
                {r.replace('x', '×')}
              </button>
            ))}
          </div>
          <label className="cam-check">
            fps
            <select value={st.fps} onChange={(e) => sim.setStream(st.resolution, Number(e.target.value))}>
              {FPS_CHOICES.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="cam-sliders">
          {SLIDERS.map(([k, key, label, min, max, step]) => (
            <label key={k}>
              <span>{t(key, label)}</span>
              <input type="range" min={min} max={max} step={step} value={st.cond[k]} onChange={(e) => sim.setCondition({ [k]: Number(e.target.value) })} />
              <b>{st.cond[k]}</b>
            </label>
          ))}
        </div>
        <div className="cam-actions">
          <button type="button" className="btn btn-sm" disabled={!varied(st.cond)} onClick={() => sim.setCondition({ ...NEUTRAL })}>
            {t('cam.cond.reset', 'Clean picture')}
          </button>
        </div>
        <p className="cam-note muted">
          {t('cam.cond.note', 'Conditions change the frames your program receives, to test how the model copes with a darker line, a dirty lens or a moved camera.')}
        </p>
      </div>
    </section>
  );
}

function Dataset({ sim, pump }: { sim: CameraSimulator; pump: Pump }) {
  const t = useT();
  const st = sim.state;
  const [split, setSplit] = useState<'latih' | 'validasi'>('latih');
  const [label, setLabel] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const keyNow = keyAt(st.sidecar, pump.shownTime)?.label ?? '';
  const name = label || keyNow;
  const valid = /^[A-Za-z0-9_-]{1,40}$/.test(name);
  return (
    <section className="panel cam-dataset">
      <div className="panel-head">
        <span className="panel-title">{t('cam.dataset', 'Take photos for a dataset')}</span>
      </div>
      <div className="cam-body">
        <div className="cam-row">
          <div className="segmented" role="group" aria-label="split">
            {(['latih', 'validasi'] as const).map((s) => (
              <button key={s} type="button" aria-pressed={split === s} onClick={() => setSplit(s)}>
                {s}
              </button>
            ))}
          </div>
          <input
            className="cam-label"
            value={label}
            placeholder={keyNow || 'label'}
            aria-label={t('cam.label', 'Label')}
            onChange={(e) => setLabel(e.target.value.trim())}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={st.bridge !== 'up' || !valid}
            onClick={async () => {
              const r = await sim.snapshot(split, name);
              setMsg({ ok: r.ok, text: r.message });
            }}
          >
            📷 {t('cam.snap', 'Take photo')}
          </button>
        </div>
        {msg && <p className={`cam-note mono ${msg.ok ? 'cam-good' : 'cam-bad'}`}>{msg.text}</p>}
        <p className="cam-note muted">
          {t('cam.snap.note', 'Saves the frame being streamed — conditions included — as dataset/<split>/<label>/<label>_0001.jpg beside the bridge. An empty label takes the key at the playhead.')}
          {st.datasetDir && (
            <>
              {' '}
              <code>{st.datasetDir}</code>
            </>
          )}
        </p>
      </div>
    </section>
  );
}

// --- results and guide --------------------------------------------------------------------------------------

function Results({ sim }: { sim: CameraSimulator }) {
  const t = useT();
  const rows = sim.state.results.slice(-100).reverse();
  return (
    <section className="panel cam-results">
      <div className="panel-head">
        <span className="panel-title">{t('cam.results', 'Results')}</span>
        <span className="spacer" />
        <span className="muted">{t('cam.results.note', 'The last 100, newest first; the exports hold all of them.')}</span>
      </div>
      {rows.length === 0 ? (
        <p className="cam-empty muted">{t('cam.results.empty', 'No result yet. Run your program — or the example in the guide below — against the stream.')}</p>
      ) : (
        <div className="scroll-x">
          <table className="cam-table">
            <thead>
              <tr>
                <th>{t('cam.r.received', 'Received')}</th>
                <th>{t('cam.r.vt', 'Video s')}</th>
                <th>{t('cam.key', 'Key')}</th>
                <th>{t('cam.r.result', 'Result')}</th>
                <th>{t('cam.r.conf', 'Confidence')}</th>
                <th>Frame</th>
                <th>{t('cam.r.classes', 'Classes')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const conf = topConfidence(r.body);
                return (
                  <tr key={r.id}>
                    <td className="mono">{r.receivedAt.slice(11, 23)}</td>
                    <td className="mono">{r.videoTime === null ? '—' : r.videoTime.toFixed(2)}</td>
                    <td className="mono">{r.key ?? '—'}</td>
                    <td className="mono">{r.body.result}</td>
                    <td className="mono">{conf === null ? '—' : conf.toFixed(2)}</td>
                    <td className="mono">{r.body.frame_id}</td>
                    <td>{[...new Set(r.body.detections.map((d) => d.class))].join(', ') || '—'}</td>
                    <td>
                      <span className={`cam-pill ${verdict(r)}`}>{verdictText(t, verdict(r))}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const CONFIG_SIM = `{
  "source": "http://127.0.0.1:8203/stream",
  "camera": "CAM-01",
  "result_url": "http://127.0.0.1:8203/result",
  "every_n_frames": 15
}`;

const CONFIG_BENCH = `"source": 0`;

export const EXAMPLE_PY = `"""Read the camera, decide, POST the result.

The same program runs on the practice bench and in the simulator; only
config.json differs: "source": 0 is the USB webcam, the bridge URL is the
simulator. This example decides at random instead of running YOLO.
"""
import json
import random
import urllib.error
import urllib.request
from datetime import datetime, timezone

import cv2

cfg = json.load(open("config.json"))
cap = cv2.VideoCapture(cfg["source"])
if not cap.isOpened():
    raise SystemExit(f"cannot open {cfg['source']}")

frame_id = 0
while True:
    ok, frame = cap.read()  # read every frame, so the picture stays current
    if not ok:
        break
    frame_id += 1
    if frame_id % cfg.get("every_n_frames", 15):
        continue
    h, w = frame.shape[:2]
    # Your model goes here: detections = model(frame) ...
    result = random.choice(["OK", "NG"])
    detections = [{"class": "roda", "confidence": round(random.uniform(0.5, 0.99), 2),
                   "box": [w // 3, h // 2, w // 10, h // 8]}]
    body = {"camera": cfg["camera"], "frame_id": frame_id,
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "result": result, "detections": detections}
    req = urllib.request.Request(cfg["result_url"], json.dumps(body).encode(),
                                 {"Content-Type": "application/json"})
    try:
        print(frame_id, result, urllib.request.urlopen(req, timeout=2).read().decode())
    except urllib.error.HTTPError as e:
        print(frame_id, "refused:", e.read().decode())
`;

function Guide() {
  const t = useT();
  return (
    <section className="panel cam-guide">
      <div className="panel-head">
        <span className="panel-title">{t('cam.guide', 'Connect your program')}</span>
      </div>
      <div className="cam-guide-body">
        <div>
          <h3>{t('cam.g.source.t', '1. Point it at the stream')}</h3>
          <p>
            {t(
              'cam.g.source',
              'Your program opens a camera with cv2.VideoCapture(source). On the practice bench the source is 0, the USB webcam; here it is the bridge’s stream. Keep the source in a config file and the program never changes:',
            )}
          </p>
          <pre className="cam-code">{CONFIG_SIM}</pre>
          <p>
            {t('cam.g.bench', 'On the practice bench, the one line that differs:')} <code>{CONFIG_BENCH}</code>
          </p>
        </div>
        <div>
          <h3>{t('cam.g.post.t', '2. POST each verdict')}</h3>
          <p>{t('cam.g.post', 'Send JSON to /result. box is x, y, width, height in pixels of the frame you read; frame_id is your own counter. A malformed result is refused with 400 and the reason.')}</p>
          <pre className="cam-code">{`POST http://127.0.0.1:8203/result
{ "camera": "CAM-01", "frame_id": 1532,
  "timestamp": "2026-12-10T08:15:30Z", "result": "NG",
  "detections": [ { "class": "roda", "confidence": 0.91,
                    "box": [412, 288, 96, 94] } ] }`}</pre>
          <p>
            {t(
              'cam.g.timing',
              'Scoring uses the video time of the last frame the bridge served when your result arrived — not the frame you analysed. A slow model is scored a little later in the video; near a segment change that can flip the key.',
            )}
          </p>
        </div>
        <div className="cam-wide">
          <h3>
            {t('cam.g.example', '3. An example program (no YOLO — it guesses)')} <CopyButton text={EXAMPLE_PY} />
          </h3>
          <pre className="cam-code">{EXAMPLE_PY}</pre>
          <p>{t('cam.g.run', 'pip install opencv-python, save it beside config.json, start the bridge, play the video here, then run it: the dashboard fills.')}</p>
        </div>
        <div className="cam-wide">
          <h3>{t('cam.g.real.t', '4. On the practice bench, with a real webcam')}</h3>
          <p>
            {t(
              'cam.g.real',
              'Start the bridge on the mini PC with --results-only and open this page there: the program reads the webcam itself and POSTs to the same /result, and this dashboard counts its verdicts and drives the stack light.',
            )}
          </p>
          <Commands lines={bridgeCommands(t, ' --results-only')} />
        </div>
      </div>
    </section>
  );
}
