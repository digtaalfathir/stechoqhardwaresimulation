import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AmrSimulator, MapInfo, Obstacle } from '../../simulators/amr/amr';
import { simControl } from '../../simulators/amr/adapter';
import type { SimEvent } from '../../simulators/core/types';
import { useSimulator } from '../../lib/use-simulator';
import { useT, type Translate } from '../../lib/i18n';
import { CopyButton } from '../copy-button';
import { EventStream, PayloadInspector } from '../event-stream';
import { CommunicationLog, ConfigPanel } from '../workspace';
import './amr.css';

/**
 * The AMR600 workspace: the floor and the robot on it beside the robot's own
 * controls; missions and mapping below, then the mission log, the event log and
 * how to drive it from a program. Everything is drawn from the bridge's world.
 */
export function AmrWorkspace({ sim }: { sim: AmrSimulator }) {
  useSimulator(sim);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const selected: SimEvent | null = sim.events.find((e) => e.seq === selectedSeq) ?? sim.events[0] ?? null;

  useEffect(() => {
    if (sim.status === 'OFFLINE') sim.applyConfig({});
  }, [sim]);

  const up = sim.state.bridge === 'up' && sim.state.world && sim.state.map;
  return (
    <>
      <StatusBar sim={sim} />
      {up && (
        <>
          <div className="amr-top">
            <FloorView sim={sim} />
            <RobotPanel sim={sim} />
          </div>
          <div className="amr-mid">
            <Missions sim={sim} />
            <Mapping sim={sim} />
          </div>
          <div className="amr-mid">
            <Runs sim={sim} />
            <Log sim={sim} />
          </div>
        </>
      )}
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

// --- status ----------------------------------------------------------------------------------------------

function stateText(t: Translate, s: string) {
  const m: Record<string, string> = {
    idle: t('amr.st.idle', 'Idle'),
    navigating: t('amr.st.navigating', 'Navigating'),
    teleop: t('amr.st.teleop', 'Manual drive'),
    blocked: t('amr.st.blocked', 'Blocked — waiting'),
    estop: t('amr.st.estop', 'E-STOP'),
    localization_lost: t('amr.st.lost', 'Localization lost'),
    battery_empty: t('amr.st.empty', 'Battery empty'),
    charging: t('amr.st.charging', 'Charging'),
    dock: t('amr.st.docking', 'Docking'),
    undock: t('amr.st.undocking', 'Undocking'),
  };
  return m[s] ?? s;
}

const BAD = new Set(['estop', 'localization_lost', 'battery_empty', 'blocked']);

function StatusBar({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  const [settings, setSettings] = useState(false);
  const st = sim.state;
  const w = st.world;
  const up = st.bridge === 'up' && !!w;
  return (
    <>
      <section className="panel amr-status">
        <span className={`amr-dot ${up && !BAD.has(w!.state) ? 'on' : 'off'}`} />
        {up && (
          <>
            <span className="amr-kv">
              <span className="muted">{t('amr.state', 'State')}</span> <b className={BAD.has(w.state) ? 'amr-bad' : ''}>{stateText(t, w.state)}</b>
            </span>
            <span className="amr-kv">
              <span className="muted">{t('amr.battery', 'Battery')}</span> <b>{w.battery.toFixed(1)} %</b>
            </span>
            <span className="amr-kv">
              <span className="muted">{t('amr.simtime', 'Sim time')}</span> <b>{fmtTime(w.t)}</b>
            </span>
            {w.speed > 1 && <span className="chip amr-fast">{t('amr.fast', 'Time sped up')} ×{w.speed}</span>}
            {w.faults.wifi && <span className="chip t-error">{t('amr.f.wifi.on', 'Wi-Fi lost — the robot API answers 503')}</span>}
          </>
        )}
        <span className="chip t-warn" title={t('amr.prov.hint', 'The AMR600 interface is not specified yet. Programs talk to a stand-in API, /api/v0, that will change when it is.')}>
          {t('amr.prov', 'PROVISIONAL interface')}
        </span>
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
      {st.lastError && up && (
        <div className="amr-refused" role="status">
          {t('amr.refused', 'The robot refused:')} <b>{st.lastError}</b>
        </div>
      )}
    </>
  );
}

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const BRIDGE_FILE = 'amr-bridge.mjs';

function bridgeCommands(t: Translate): [string, string][] {
  const file = new URL(BRIDGE_FILE, location.href.split('#')[0]).href;
  return [
    ['Linux / macOS / CMD', `curl -fsSL ${file} -o ${BRIDGE_FILE} && node ${BRIDGE_FILE}`],
    ['PowerShell', `irm ${file} -OutFile ${BRIDGE_FILE}; node ${BRIDGE_FILE}`],
    [t('cam.start.repo', 'In this repository'), 'npm run amr-bridge'],
  ];
}

function Commands({ lines }: { lines: [string, string][] }) {
  return (
    <>
      {lines.map(([label, command]) => (
        <div key={label} className="amr-cmd">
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
    <section className="panel amr-start">
      <h3>{t('amr.start.title', 'Start the AMR bridge')}</h3>
      <p>
        {t(
          'amr.start.note',
          'The robot runs in a small local bridge, so your program can drive it over the network: it simulates the floor, the LiDAR, the safety fields and the missions on 127.0.0.1:8204. One file, Node 20+ only.',
        )}
      </p>
      <Commands lines={bridgeCommands(t)} />
    </section>
  );
}

// --- the floor -------------------------------------------------------------------------------------------

type Tool = 'goal' | 'person' | 'pallet' | 'erase' | 'pose' | 'station';

const TOOLS: [Tool, string, string][] = [
  ['goal', 'amr.tool.goal', 'Goal'],
  ['person', 'amr.tool.person', 'Person'],
  ['pallet', 'amr.tool.pallet', 'Pallet'],
  ['erase', 'amr.tool.erase', 'Remove'],
  ['pose', 'amr.tool.pose', 'Set pose'],
  ['station', 'amr.tool.station', 'Station'],
];

/** The static map, drawn once per map version at the grid's own resolution. */
function mapImage(map: MapInfo, cells: Uint8Array | null, dark: boolean) {
  const c = document.createElement('canvas');
  c.width = map.cols;
  c.height = map.rows;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(map.cols, map.rows);
  const occ = dark ? [205, 212, 222] : [52, 60, 72];
  const free = dark ? [24, 28, 34] : [250, 250, 247];
  const unknown = dark ? [44, 48, 56] : [214, 216, 220];
  for (let row = 0; row < map.rows; row++)
    for (let col = 0; col < map.cols; col++) {
      const i = row * map.cols + col;
      const o = ((map.rows - 1 - row) * map.cols + col) * 4; // y up → canvas rows down
      const rgb = cells ? (cells[i] === 2 ? occ : cells[i] === 1 ? free : unknown) : map.cells[i] ? occ : free;
      img.data[o] = rgb[0];
      img.data[o + 1] = rgb[1];
      img.data[o + 2] = rgb[2];
      img.data[o + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  return c;
}

function FloorView({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  const st = sim.state;
  const w = st.world!;
  const map = st.map!;
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 600, h: 360 });
  const [tool, setTool] = useState<Tool>('goal');
  const [stationId, setStationId] = useState('S4');
  const [showLidar, setShowLidar] = useState(true);
  const [showTruth, setShowTruth] = useState(true);
  const [drag, setDrag] = useState<{ x: number; y: number; theta: number } | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const dark = document.documentElement.dataset.theme === 'dark';
  const images = useRef(new Map<string, HTMLCanvasElement>());
  const image = (key: string, cells: Uint8Array | null) => {
    if (!images.current.has(key)) {
      if (images.current.size > 4) images.current.clear();
      images.current.set(key, mapImage(map, cells, dark));
    }
    return images.current.get(key)!;
  };

  // Fit the map to the column and to what is left of the window.
  useLayoutEffect(() => {
    const el = wrap.current!;
    const fit = () => {
      const top = el.getBoundingClientRect().top;
      const room = window.innerHeight - Math.min(Math.max(top, 0), 0.4 * window.innerHeight) - 70;
      const bw = Math.min(el.clientWidth, Math.max(240, room) * (map.width / map.height));
      setSize({ w: Math.floor(bw), h: Math.floor((bw * map.height) / map.width) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [map.width, map.height]);

  const s = size.w / map.width;
  const toWorld = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / s, y: map.height - (e.clientY - r.top) / s };
  };

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const P = (x: number, y: number): [number, number] => [x * s, (map.height - y) * s];
    // The scanned map shows while it is being built, and while navigation plans on it.
    const builtShown = st.built?.built && (w.mapping || w.savedMap) ? st.built : null;
    const floor = image(`${map.version}:${dark}`, null);
    ctx.imageSmoothingEnabled = false;
    if (builtShown) {
      // What the scans have built, with the real floor showing faintly through.
      ctx.drawImage(image(`${map.version}:${dark}:b${builtShown.version}`, builtShown.built), 0, 0, size.w, size.h);
      ctx.globalAlpha = 0.18;
      ctx.drawImage(floor, 0, 0, size.w, size.h);
      ctx.globalAlpha = 1;
    } else ctx.drawImage(floor, 0, 0, size.w, size.h);
    ctx.imageSmoothingEnabled = true;
    const ink = dark ? '#e5e9ef' : '#1f2630';
    ctx.lineWidth = 1;

    // Floor marks: lanes and zones.
    for (const m of map.marks ?? []) {
      ctx.strokeStyle = dark ? 'rgba(240,200,60,.45)' : 'rgba(200,150,0,.55)';
      ctx.setLineDash([6, 5]);
      if (m.points) {
        ctx.beginPath();
        m.points.forEach(([x, y], i) => (i ? ctx.lineTo(...P(x, y)) : ctx.moveTo(...P(x, y))));
        ctx.stroke();
      } else if (m.rect) {
        const [x, y, rw, rh] = m.rect;
        ctx.strokeRect(...P(x, y + rh), rw * s, rh * s);
        if (m.label) {
          ctx.fillStyle = ctx.strokeStyle;
          ctx.font = '600 10px system-ui';
          ctx.fillText(m.label, ...P(x + 0.1, y + 0.15));
        }
      }
      ctx.setLineDash([]);
    }

    // Stations.
    for (const st2 of w.stations) {
      const [x, y] = P(st2.x, st2.y);
      const waiting = w.mission?.state === 'waiting' && w.mission.steps[w.mission.step]?.station === st2.id;
      ctx.fillStyle = st2.kind === 'dock' ? '#17a55f' : st2.kind === 'trolley' ? '#8a5cd6' : waiting ? '#e8901f' : '#2f6fdf';
      ctx.beginPath();
      ctx.arc(x, y, Math.max(4, 0.16 * s), 0, 2 * Math.PI);
      ctx.fill();
      ctx.strokeStyle = ctx.fillStyle;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(st2.theta) * 0.45 * s, y - Math.sin(st2.theta) * 0.45 * s);
      ctx.stroke();
      ctx.fillStyle = ink;
      ctx.font = '600 11px system-ui';
      ctx.fillText(st2.id, x + 7, y - 7);
    }

    // Path and goal.
    if (w.path && w.path.length > 1) {
      ctx.strokeStyle = '#2f6fdf';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      w.path.forEach(([x, y], i) => (i ? ctx.lineTo(...P(x, y)) : ctx.moveTo(...P(x, y))));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
    }

    // Obstacles.
    for (const o of w.obstacles) drawObstacle(ctx, o, P, s);

    // Trolleys.
    for (const tr of w.trolleys) {
      box(ctx, P, s, tr.x, tr.y, tr.theta, tr.w, tr.h, tr.hooked ? 'rgba(138,92,214,.35)' : 'rgba(138,92,214,.18)', '#8a5cd6');
      ctx.fillStyle = '#8a5cd6';
      ctx.font = '600 10px system-ui';
      ctx.fillText(tr.id, ...P(tr.x - 0.2, tr.y + tr.h / 2 + 0.1));
    }

    const R = map.robot;
    const T = w.truth;
    // Safety fields in front of the robot, from the bumper forward.
    const cos = Math.cos(T.theta);
    const sin = Math.sin(T.theta);
    const rect = (x0: number, x1: number, half: number, fill: string) => {
      const pts: [number, number][] = [[x0, -half], [x1, -half], [x1, half], [x0, half]];
      ctx.fillStyle = fill;
      ctx.beginPath();
      pts.forEach(([a, b], i) => {
        const p = P(T.x + a * cos - b * sin, T.y + a * sin + b * cos);
        i ? ctx.lineTo(...p) : ctx.moveTo(...p);
      });
      ctx.closePath();
      ctx.fill();
    };
    const half = R.width / 2 + 0.1;
    const front = R.length / 2;
    rect(front, front + w.safety.warn_zone_m, half, w.safety.level === 'warn' ? 'rgba(232,144,31,.38)' : 'rgba(232,144,31,.16)');
    rect(front, front + w.safety.stop_zone_m, half, w.safety.level === 'stop' ? 'rgba(220,50,50,.55)' : 'rgba(220,50,50,.22)');

    // LiDAR returns, from the sensor at the robot's real pose.
    if (showLidar && w.scan?.ranges) {
      const ox = T.x + R.lidar.x * cos;
      const oy = T.y + R.lidar.x * sin;
      ctx.fillStyle = 'rgba(230,40,90,.85)';
      w.scan.ranges.forEach((r, k) => {
        if (r >= w.scan.range) return;
        const a = T.theta + w.scan.angleMin + k * w.scan.angleStep;
        const [px, py] = P(ox + r * Math.cos(a), oy + r * Math.sin(a));
        ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
      });
    }

    // The robot: true pose solid, what it believes outlined.
    if (showTruth || !w.pose) robotShape(ctx, P, s, T, R, w.estop ? '#dc3232' : w.charging ? '#17a55f' : '#f0a020', ink, true);
    if (w.pose) robotShape(ctx, P, s, w.pose, R, 'transparent', '#2f6fdf', false);
    else {
      ctx.fillStyle = '#dc3232';
      ctx.font = '700 16px system-ui';
      ctx.fillText('?', ...P(T.x + 0.5, T.y + 0.5));
    }

    // A pose being dragged out.
    if (drag) {
      ctx.strokeStyle = tool === 'pose' ? '#17a55f' : '#2f6fdf';
      ctx.lineWidth = 2;
      const [x, y] = P(drag.x, drag.y);
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, 2 * Math.PI);
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(drag.theta) * 0.8 * s, y - Math.sin(drag.theta) * 0.8 * s);
      ctx.stroke();
    }
  });

  const onDown = (e: React.PointerEvent) => {
    const p = toWorld(e);
    if (tool === 'goal' || tool === 'pose' || tool === 'station') {
      (e.target as Element).setPointerCapture(e.pointerId);
      setDrag({ ...p, theta: tool === 'station' ? 0 : w.truth.theta });
      return;
    }
    const base2 = sim.bridgeUrl();
    if (tool === 'person' || tool === 'pallet') void sim.command(() => simControl.addObstacle(base2, tool, p));
    if (tool === 'erase') {
      const near = [...w.obstacles].sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
      if (near && Math.hypot(near.x - p.x, near.y - p.y) < 1) void simControl.removeObstacle(base2, near.id);
    }
  };
  const onMove = (e: React.PointerEvent) => {
    const p = toWorld(e);
    setHover(p);
    if (drag && Math.hypot(p.x - drag.x, p.y - drag.y) > 0.15) setDrag({ ...drag, theta: Math.atan2(p.y - drag.y, p.x - drag.x) });
  };
  const onUp = () => {
    if (!drag) return;
    const g = { x: +drag.x.toFixed(2), y: +drag.y.toFixed(2), theta: +drag.theta.toFixed(3) };
    setDrag(null);
    if (tool === 'goal') void sim.command((b) => sim.api.goal(b, g));
    if (tool === 'pose') void sim.command((b) => sim.api.relocalize(b, g));
    if (tool === 'station') void sim.command((b) => simControl.addStation(b, { id: stationId.trim() || 'S4', ...g }));
  };

  // Keyboard teleop while the map has focus.
  const keys = useRef(new Set<string>());
  const [teleSpeed, setTeleSpeed] = useState(0.5);
  useTeleop(sim, () => {
    const k = keys.current;
    const v = (k.has('ArrowUp') || k.has('w') ? 1 : 0) - (k.has('ArrowDown') || k.has('s') ? 0.5 : 0);
    const r = (k.has('ArrowLeft') || k.has('a') ? 1 : 0) - (k.has('ArrowRight') || k.has('d') ? 1 : 0);
    return k.size ? [v * teleSpeed, r * 0.8] : null;
  });
  const onKey = (down: boolean) => (e: React.KeyboardEvent) => {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd'].includes(k)) return;
    e.preventDefault();
    if (down) keys.current.add(k);
    else keys.current.delete(k);
  };

  return (
    <section className="panel amr-floor">
      <div className="amr-tools" role="toolbar" aria-label={t('amr.tools', 'Map tools')}>
        {TOOLS.map(([id, key, en]) => (
          <button key={id} type="button" className={`btn btn-sm${tool === id ? ' btn-primary' : ''}`} aria-pressed={tool === id} onClick={() => setTool(id)}>
            {t(key, en)}
          </button>
        ))}
        {tool === 'station' && (
          <input className="amr-input amr-sid" value={stationId} maxLength={12} onChange={(e) => setStationId(e.target.value)} aria-label={t('amr.sid', 'Station id')} />
        )}
        <span className="spacer" />
        <label className="amr-check">
          <input type="checkbox" checked={showLidar} onChange={(e) => setShowLidar(e.target.checked)} /> LiDAR
        </label>
        <label className="amr-check">
          <input type="checkbox" checked={showTruth} onChange={(e) => setShowTruth(e.target.checked)} /> {t('amr.truth', 'True pose')}
        </label>
      </div>
      <div ref={wrap} className="amr-mapwrap">
        <canvas
          ref={canvas}
          className="amr-map"
          style={{ width: size.w, height: size.h }}
          tabIndex={0}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey(true)}
          onKeyUp={onKey(false)}
          onBlur={() => keys.current.clear()}
          aria-label={t('amr.map.aria', 'Factory floor map. Click to use the selected tool; with focus, arrow keys or WASD drive the robot.')}
        />
      </div>
      <div className="amr-legend muted">
        <span>{map.name}</span>
        <span>
          {map.width}×{map.height} m · {map.resolution} m/cell
        </span>
        {hover && (
          <span className="mono">
            x {hover.x.toFixed(2)} · y {hover.y.toFixed(2)}
          </span>
        )}
        <span className="spacer" />
        <span>
          <i className="amr-sw sw-truth" /> {t('amr.lg.truth', 'real robot')}
        </span>
        <span>
          <i className="amr-sw sw-est" /> {t('amr.lg.est', 'where it thinks it is')}
        </span>
        <span>
          <i className="amr-sw sw-stop" /> {t('amr.lg.stop', 'stop')} / <i className="amr-sw sw-warn" /> {t('amr.lg.warn', 'slow field')}
        </span>
        <label className="amr-check">
          {t('amr.tele.speed', 'Key speed')}{' '}
          <select className="amr-input" value={teleSpeed} onChange={(e) => setTeleSpeed(+e.target.value)}>
            {[0.2, 0.5, 1].map((v) => (
              <option key={v} value={v}>
                {v} m/s
              </option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
}

function box(ctx: CanvasRenderingContext2D, P: (x: number, y: number) => [number, number], s: number, x: number, y: number, th: number, l: number, wd: number, fill: string, stroke: string) {
  const [px, py] = P(x, y);
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(-th);
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.fillRect((-l / 2) * s, (-wd / 2) * s, l * s, wd * s);
  ctx.strokeRect((-l / 2) * s, (-wd / 2) * s, l * s, wd * s);
  ctx.restore();
}

function robotShape(
  ctx: CanvasRenderingContext2D,
  P: (x: number, y: number) => [number, number],
  s: number,
  pose: { x: number; y: number; theta: number },
  R: MapInfo['robot'],
  fill: string,
  stroke: string,
  solid: boolean,
) {
  ctx.lineWidth = solid ? 1.5 : 2;
  if (!solid) ctx.setLineDash([4, 3]);
  box(ctx, P, s, pose.x, pose.y, pose.theta, R.length, R.width, fill, stroke);
  ctx.setLineDash([]);
  const [px, py] = P(pose.x, pose.y);
  ctx.strokeStyle = stroke;
  ctx.beginPath();
  ctx.moveTo(px, py);
  ctx.lineTo(px + Math.cos(pose.theta) * (R.length / 2) * s, py - Math.sin(pose.theta) * (R.length / 2) * s);
  ctx.stroke();
  ctx.lineWidth = 1;
}

function drawObstacle(ctx: CanvasRenderingContext2D, o: Obstacle, P: (x: number, y: number) => [number, number], s: number) {
  if (o.kind === 'person') {
    const [x, y] = P(o.x, o.y);
    ctx.fillStyle = '#dc3232';
    ctx.beginPath();
    ctx.arc(x, y, (o.r ?? 0.25) * s, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${Math.max(9, 0.3 * s)}px system-ui`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('P', x, y + 0.5);
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  } else box(ctx, P, s, o.x, o.y, o.theta ?? 0, o.w ?? 1.2, o.h ?? 0.8, 'rgba(150,100,40,.55)', '#7a5020');
}

/** Sends a held teleop command every 150 ms — the bridge stops the robot 0.5 s after the last one. */
function useTeleop(sim: AmrSimulator, read: () => [number, number] | null) {
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    let was = false;
    const id = setInterval(() => {
      const cmd = readRef.current();
      if (cmd) void sim.command((b) => sim.api.teleop(b, cmd[0], cmd[1]));
      else if (was) void sim.api.teleop(sim.bridgeUrl(), 0, 0);
      was = !!cmd;
    }, 150);
    return () => clearInterval(id);
  }, [sim]);
}

// --- the robot -------------------------------------------------------------------------------------------

function RobotPanel({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  const w = sim.state.world!;
  const run = (fn: (b: string) => Promise<unknown>) => () => void sim.command(fn as never);
  const held = useRef<[number, number] | null>(null);
  useTeleop(sim, () => held.current);
  const pad = (v: number, r: number, label: string, aria: string) => (
    <button
      type="button"
      className="btn amr-pad-btn"
      aria-label={aria}
      onPointerDown={(e) => {
        (e.target as Element).setPointerCapture(e.pointerId);
        held.current = [v, r];
      }}
      onPointerUp={() => (held.current = null)}
      onPointerCancel={() => (held.current = null)}
    >
      {label}
    </button>
  );
  const est = w.pose;
  return (
    <section className="panel amr-robot">
      <div className="panel-head">
        <span className="panel-title">{t('amr.robot', 'Robot')}</span>
        <span className="chip">{sim.state.map?.robot.length}×{sim.state.map?.robot.width} m</span>
      </div>
      <div className="amr-robot-body">
        <div className="amr-batt" title={t('amr.battery', 'Battery')}>
          <span style={{ width: `${w.battery}%` }} className={w.battery < 20 ? 'low' : ''} />
          <b>
            {w.battery.toFixed(1)} %{w.charging ? ` · ${t('amr.st.charging', 'Charging')}` : ''}
          </b>
        </div>
        <dl className="amr-dl">
          <dt>{t('amr.speed', 'Speed')}</dt>
          <dd>
            {w.velocity.v.toFixed(2)} m/s · {w.velocity.w.toFixed(2)} rad/s
          </dd>
          <dt>{t('amr.pose', 'Pose (estimate)')}</dt>
          <dd>{est ? `${est.x.toFixed(2)}, ${est.y.toFixed(2)}, ${((est.theta * 180) / Math.PI).toFixed(0)}°` : t('amr.st.lost', 'Localization lost')}</dd>
          <dt>{t('amr.field', 'Safety field')}</dt>
          <dd className={`amr-field f-${w.safety.level}`}>
            {w.safety.level} · {t('amr.stopzone', 'stop')} {w.safety.stop_zone_m.toFixed(2)} m · {t('amr.warnzone', 'slow')} {w.safety.warn_zone_m.toFixed(2)} m
          </dd>
          <dt>{t('amr.trolley', 'Trolley')}</dt>
          <dd>{w.trolley ?? '—'}</dd>
          <dt>{t('amr.odo', 'Odometer')}</dt>
          <dd>{w.distance.toFixed(1)} m</dd>
        </dl>

        <div className="amr-estop-row">
          <button
            type="button"
            className="amr-estop"
            aria-pressed={w.estop}
            onClick={run((b) => simControl.estopButton(b, true))}
            title={t('amr.estop.hint', 'The red button on the robot. It needs no Wi-Fi.')}
          >
            {t('amr.estop', 'E-STOP')}
          </button>
          <button type="button" className="btn" disabled={!w.estop && !w.bumped} onClick={run((b) => simControl.estopButton(b, false))}>
            {t('amr.reset', 'Reset')}
          </button>
        </div>

        <div className="amr-btns">
          <button type="button" className="btn btn-sm" onClick={run(sim.api.cancel)}>
            {t('amr.cancel', 'Stop goal')}
          </button>
          <button type="button" className="btn btn-sm" onClick={run(w.charging ? sim.api.undock : sim.api.dock)}>
            {w.charging ? t('amr.undock', 'Undock') : t('amr.dock', 'Dock & charge')}
          </button>
          <button type="button" className="btn btn-sm" onClick={run(w.trolley ? sim.api.unhook : sim.api.hook)}>
            {w.trolley ? t('amr.unhook', 'Unhook trolley') : t('amr.hook', 'Hook trolley')}
          </button>
        </div>

        <div className="amr-sub">{t('amr.teleop', 'Drive by hand (hold)')}</div>
        <div className="amr-pad">
          <span />
          {pad(0.5, 0, '▲', t('amr.fwd', 'Forward'))}
          <span />
          {pad(0, 0.8, '⟲', t('amr.left', 'Turn left'))}
          {pad(-0.2, 0, '▼', t('amr.back', 'Reverse'))}
          {pad(0, -0.8, '⟳', t('amr.right', 'Turn right'))}
        </div>
        <p className="amr-hint muted">{t('amr.keys', 'Or click the map and use the arrow keys / WASD.')}</p>

        <div className="amr-sub">{t('amr.faults', 'Faults')}</div>
        <div className="amr-faults">
          {(
            [
              ['wifi', t('amr.f.wifi', 'Wi-Fi lost')],
              ['localization', t('amr.f.loc', 'Localization lost')],
              ['docking', t('amr.f.dock', 'Docking fails')],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="amr-check">
              <input type="checkbox" checked={w.faults[k]} onChange={(e) => void sim.command((b) => simControl.faults(b, { [k]: e.target.checked }))} /> {label}
            </label>
          ))}
        </div>
        {w.state === 'localization_lost' && !w.faults.localization && (
          <p className="amr-hint">{t('amr.reloc', 'Pick “Set pose” and drag on the map where the robot really is, facing its way, to relocalize.')}</p>
        )}

        <div className="amr-sub">{t('amr.simctl', 'Simulation')}</div>
        <div className="amr-btns">
          <span className="muted">{t('amr.timespeed', 'Time')}</span>
          {[1, 2, 5, 10].map((v) => (
            <button key={v} type="button" className={`btn btn-sm${w.speed === v ? ' btn-primary' : ''}`} onClick={() => void simControl.speed(sim.bridgeUrl(), v)}>
              ×{v}
            </button>
          ))}
        </div>
        <div className="amr-btns">
          <span className="muted">{t('amr.setbatt', 'Battery')}</span>
          {[100, 50, 15, 3].map((v) => (
            <button key={v} type="button" className="btn btn-sm" onClick={() => void simControl.battery(sim.bridgeUrl(), v)}>
              {v} %
            </button>
          ))}
          <button type="button" className="btn btn-sm" onClick={() => void simControl.clearObstacles(sim.bridgeUrl())}>
            {t('amr.clearobs', 'Clear obstacles')}
          </button>
        </div>
      </div>
    </section>
  );
}

// --- missions --------------------------------------------------------------------------------------------

function Missions({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  const w = sim.state.world!;
  const [repeat, setRepeat] = useState(1);
  const [interval, setIntervalS] = useState(0);
  const [auto, setAuto] = useState(0);
  const m = w.mission;
  const waitingAt = m?.state === 'waiting' ? m.steps[m.step]?.station : null;
  const acceptStations = [...new Set(sim.state.missions.flatMap((x) => x.steps.filter((s) => s.action === 'accept').map((s) => s.station)))];
  const start = (id: string, o = { repeat, intervalS: interval, autoAcceptS: auto }) => void sim.command((b) => sim.api.startMission(b, id, o));
  return (
    <section className="panel amr-missions">
      <div className="panel-head">
        <span className="panel-title">{t('amr.missions', 'Missions')}</span>
        <button type="button" className="btn btn-sm btn-danger" disabled={!m && !w.queued} onClick={() => void sim.command(sim.api.cancelMissions)}>
          {t('amr.cancelall', 'Cancel all')}
        </button>
      </div>
      <div className="amr-pad-body">
        <div className="amr-now">
          {m ? (
            <>
              <b>
                {m.name} · {m.of}
              </b>
              <div className="amr-steps">
                {m.steps.map((s, i) => (
                  <span key={i} className={`chip${i < m.step ? ' t-ok' : i === m.step ? (m.state === 'waiting' ? ' t-warn' : ' t-active') : ''}`}>
                    {s.station} · {s.action}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <span className="muted">{t('amr.nomission', 'No mission running.')}</span>
          )}
          {w.queue.length > 0 && (
            <div className="muted amr-queue">
              {t('amr.queue', 'Queued')}: {w.queue.slice(0, 6).map((q) => `${q.name} ${q.of}${q.in_s ? ` (${t('amr.in', 'in')} ${q.in_s} s)` : ''}`).join(' · ')}
              {w.queue.length > 6 ? ' …' : ''}
            </div>
          )}
        </div>

        <div className="amr-sub">{t('amr.accepts', 'Accept buttons at the stations')}</div>
        <div className="amr-btns">
          {acceptStations.map((id) => (
            <button key={id} type="button" className={`btn${waitingAt === id ? ' btn-primary amr-blink' : ''}`} disabled={waitingAt !== id} onClick={() => void sim.command((b) => sim.api.accept(b, id))}>
              ✓ {id}
            </button>
          ))}
        </div>

        <div className="amr-sub">{t('amr.startm', 'Start a mission')}</div>
        <div className="amr-form">
          <label>
            {t('amr.repeat', 'Repeat')}
            <input className="amr-input" type="number" min={1} max={100} value={repeat} onChange={(e) => setRepeat(Math.max(1, Math.min(100, +e.target.value || 1)))} />
          </label>
          <label>
            {t('amr.every', 'Every (s)')}
            <input className="amr-input" type="number" min={0} value={interval} onChange={(e) => setIntervalS(Math.max(0, +e.target.value || 0))} />
          </label>
          <label title={t('amr.auto.hint', 'A practice aid: accepts by itself after this many seconds. 0 = an operator must press accept, as on the real line.')}>
            {t('amr.auto', 'Auto-accept (s)')}
            <input className="amr-input" type="number" min={0} value={auto} onChange={(e) => setAuto(Math.max(0, +e.target.value || 0))} />
          </label>
        </div>
        <ul className="amr-mlist">
          {sim.state.missions.map((x) => (
            <li key={x.id}>
              <span>
                <b>{x.id}</b> {x.name}
                <span className="muted"> — {x.steps.map((s) => `${s.station}:${s.action}`).join(' → ')}</span>
              </span>
              <button type="button" className="btn btn-sm" onClick={() => start(x.id)}>
                {t('amr.go', 'Start')}
              </button>
            </li>
          ))}
        </ul>
        <div className="amr-btns">
          <button
            type="button"
            className="btn btn-sm"
            title={t('amr.t20.hint', 'Queues M1 twenty times with a 3 s auto-accept and runs the clock ×10, for the mission log.')}
            onClick={() => {
              void simControl.speed(sim.bridgeUrl(), 10);
              start('M1', { repeat: 20, intervalS: 0, autoAcceptS: 3 });
            }}
          >
            {t('amr.t20', '20-mission test')}
          </button>
          {auto > 0 && <span className="chip t-warn">{t('amr.auto.on', 'Auto-accept is a practice aid')}</span>}
        </div>
      </div>
    </section>
  );
}

// --- mapping ---------------------------------------------------------------------------------------------

function Mapping({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  const w = sim.state.world!;
  const [scale, setScale] = useState(0.05);
  const [msg, setMsg] = useState<string | null>(null);
  const b = sim.bridgeUrl();

  const importImage = async (file: File) => {
    setMsg(null);
    const bmp = await createImageBitmap(file).catch(() => null);
    if (!bmp) return setMsg(t('amr.img.bad', 'That file is not an image.'));
    const res = Math.min(0.5, Math.max(0.02, scale));
    const cols = Math.round((bmp.width * scale) / res);
    const rows = Math.round((bmp.height * scale) / res);
    if (cols * rows > 2_000_000 || cols < 20 || rows < 20) return setMsg(t('amr.img.size', 'The map must be 20–2,000,000 cells: change the m/px scale.'));
    const c = new OffscreenCanvas(cols, rows);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0, cols, rows);
    const px = ctx.getImageData(0, 0, cols, rows).data;
    // Dark pixels are walls; the image's top row is the far side of the floor (y up).
    const cells = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++)
      for (let col = 0; col < cols; col++) {
        const o = (r * cols + col) * 4;
        cells[(rows - 1 - r) * cols + col] = px[o + 3] > 128 && px[o] + px[o + 1] + px[o + 2] < 3 * 128 ? 1 : 0;
      }
    let bin = '';
    for (let i = 0; i < cells.length; i += 0x8000) bin += String.fromCharCode(...cells.subarray(i, i + 0x8000));
    const r = await sim.command((base) =>
      simControl.loadMap(base, { name: file.name, width: +(cols * res).toFixed(3), height: +(rows * res).toFixed(3), resolution: res, occupancy: btoa(bin) }),
    );
    setMsg(r.ok ? t('amr.img.ok', 'Map loaded. The robot starts in the middle: use Set pose if that is inside a wall, then add stations.') : (r.error ?? 'refused'));
  };

  return (
    <section className="panel amr-mapping">
      <div className="panel-head">
        <span className="panel-title">{t('amr.mapping', 'Mapping')}</span>
        {w.mapping && <span className="chip t-active">{t('amr.mapping.on', 'Mapping…')}</span>}
        {w.savedMap && !w.mapping && <span className="chip t-ok">{t('amr.saved', 'Planning on the scanned map')}</span>}
      </div>
      <div className="amr-pad-body">
        <p className="amr-hint muted">
          {t(
            'amr.mapping.note',
            'Start mapping, then drive the robot by hand around the floor: the LiDAR builds the map (grey = not seen yet). Stop and save, and navigation plans only through what the scans saw free.',
          )}
        </p>
        <div className="amr-btns">
          <button type="button" className="btn btn-sm btn-primary" disabled={w.mapping} onClick={() => void sim.command((x) => sim.api.mapping(x, true))}>
            {t('amr.map.start', 'Start mapping')}
          </button>
          <button type="button" className="btn btn-sm" disabled={!w.mapping} onClick={() => void sim.command((x) => sim.api.mapping(x, false, true))}>
            {t('amr.map.save', 'Stop & save')}
          </button>
          <button type="button" className="btn btn-sm" disabled={!w.mapping} onClick={() => void sim.command((x) => sim.api.mapping(x, false, false))}>
            {t('amr.map.discard', 'Stop, don’t save')}
          </button>
          <button type="button" className="btn btn-sm" disabled={!w.savedMap} onClick={() => void simControl.discardSaved(b)}>
            {t('amr.map.forget', 'Forget scanned map')}
          </button>
        </div>
        <div className="amr-sub">{t('amr.loadmap', 'Load a floor')}</div>
        <div className="amr-btns">
          <button type="button" className="btn btn-sm" onClick={() => void sim.command(simControl.defaultMap)}>
            {t('amr.dojo', 'Dojo map (default)')}
          </button>
          <label className="amr-check">
            {t('amr.scale', 'Image scale')}
            <input className="amr-input amr-num" type="number" step={0.01} min={0.005} max={1} value={scale} onChange={(e) => setScale(+e.target.value || 0.05)} /> m/px
          </label>
          <label className="btn btn-sm amr-file">
            {t('amr.img', 'Import image…')}
            <input type="file" accept="image/*" onChange={(e) => e.target.files?.[0] && void importImage(e.target.files[0])} />
          </label>
        </div>
        <p className="amr-hint muted">{t('amr.img.note', 'A floor plan image: dark pixels are walls, light pixels are free floor.')}</p>
        {msg && <p className="amr-hint">{msg}</p>}
      </div>
    </section>
  );
}

// --- logs ------------------------------------------------------------------------------------------------

function download(name: string, text: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function Runs({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  const runs = sim.state.world!.runs;
  const done = runs.filter((r) => r.result === 'done');
  const mean = done.length ? done.reduce((a, r) => a + r.cycleS, 0) / done.length : 0;
  const [err, setErr] = useState<string | null>(null);
  return (
    <section className="panel amr-runs">
      <div className="panel-head">
        <span className="panel-title">{t('amr.runs', 'Mission log')}</span>
        <span className="muted amr-small">
          {done.length}/{runs.length} {t('amr.ok', 'done')} · {t('amr.mean', 'mean cycle')} {mean.toFixed(1)} s
        </span>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!runs.length}
          onClick={() =>
            sim.api
              .runsCsv(sim.bridgeUrl())
              .then((csv) => (setErr(null), download('amr-missions.csv', csv, 'text/csv')))
              .catch((e: Error) => setErr(e.message))
          }
        >
          {t('amr.csv', 'Export CSV')}
        </button>
      </div>
      {err && <p className="amr-hint amr-bad">{err}</p>}
      <div className="amr-tablewrap">
        <table className="amr-table">
          <thead>
            <tr>
              <th>#</th>
              <th>{t('amr.col.mission', 'Mission')}</th>
              <th>{t('amr.col.result', 'Result')}</th>
              <th>{t('amr.col.cycle', 'Cycle s')}</th>
              <th>{t('amr.col.stops', 'Stops')}</th>
              <th>{t('amr.col.wait', 'Wait s')}</th>
              <th>m</th>
            </tr>
          </thead>
          <tbody>
            {runs
              .slice()
              .reverse()
              .map((r) => (
                <tr key={r.id}>
                  <td>{r.id}</td>
                  <td>
                    {r.mission} {r.of}
                  </td>
                  <td className={r.result === 'done' ? 'amr-good' : 'amr-bad'} title={r.reason}>
                    {r.result}
                    {r.reason ? ` — ${r.reason}` : ''}
                  </td>
                  <td>{r.cycleS}</td>
                  <td>{r.stops}</td>
                  <td>{r.waitS}</td>
                  <td>{r.distanceM}</td>
                </tr>
              ))}
            {!runs.length && (
              <tr>
                <td colSpan={7} className="muted">
                  {t('amr.noruns', 'Finished missions appear here.')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Log({ sim }: { sim: AmrSimulator }) {
  const t = useT();
  return (
    <section className="panel amr-log">
      <div className="panel-head">
        <span className="panel-title">{t('amr.log', 'Robot log')}</span>
      </div>
      <ol className="amr-loglist">
        {sim.state.log.map((e) => (
          <li key={e.seq} className={e.level === 'error' ? 'amr-bad' : e.level === 'warn' ? 'amr-warn' : ''}>
            <span className="mono muted">{fmtTime(e.t)}</span> <span className="chip">{e.kind}</span> {e.message}
          </li>
        ))}
      </ol>
    </section>
  );
}

// --- guide -----------------------------------------------------------------------------------------------

const ENDPOINTS: [string, string][] = [
  ['GET  /api/v0/status', 'state, pose (estimate), velocity, battery, safety, mission'],
  ['GET  /api/v0/scan', 'LiDAR ranges: angleMin, angleStep, range, ranges[]'],
  ['GET  /api/v0/map', 'occupancy grid (base64) and stations'],
  ['POST /api/v0/goal', '{"x", "y", "theta"} or {"station": "S1"}'],
  ['POST /api/v0/cancel', 'stop the current goal'],
  ['POST /api/v0/teleop', '{"v": m/s, "w": rad/s} — resend within 0.5 s'],
  ['POST /api/v0/estop · /reset', 'software e-stop and its reset'],
  ['POST /api/v0/localization/initialpose', '{"x", "y", "theta"}'],
  ['POST /api/v0/dock · /undock', 'charger'],
  ['POST /api/v0/trolley/hook · /unhook', 'trolley behind the robot'],
  ['POST /api/v0/mapping/start · /stop', '{"save": true}'],
  ['GET/POST /api/v0/missions', 'list, or define {"id", "name", "steps"}'],
  ['POST /api/v0/missions/start', '{"mission", "repeat", "interval_s", "auto_accept_s"}'],
  ['POST /api/v0/missions/accept · /cancel', '{"station"?}'],
  ['GET  /api/v0/missions/log.csv', 'the mission log'],
  ['WS   /api/v0/ws', 'status + scan at 10 Hz; send {"op": "POST /api/v0/teleop", "body": {…}}'],
];

const EXAMPLE_PY = `# PROVISIONAL API — changes when the AMR600 interface is specified.
import json, time, urllib.request

BASE = "http://127.0.0.1:8204/api/v0"

def call(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        return json.load(r)

call("POST", "/goal", {"station": "S1"})
while True:
    s = call("GET", "/status")
    print(s["state"], s["pose"], s["battery"], s["safety"]["level"])
    if s["state"] == "idle":
        break
    time.sleep(0.5)`;

function Guide() {
  const t = useT();
  return (
    <section className="panel amr-guide">
      <div className="panel-head">
        <span className="panel-title">{t('amr.guide', 'Drive it from a program')}</span>
        <span className="chip t-warn">{t('amr.prov', 'PROVISIONAL interface')}</span>
      </div>
      <div className="amr-guide-body">
        <div className="amr-wide">
          <p>
            {t(
              'amr.g.prov',
              'The AMR600 interface specification does not exist yet, so this is a stand-in, /api/v0: plain HTTP + JSON and a WebSocket. Do not build a product on it — when the real interface is known, only the adapter in this simulator changes, and your program will need updating too.',
            )}
          </p>
          <Commands lines={bridgeCommands(t)} />
        </div>
        <div>
          <h3>{t('amr.g.api', 'Endpoints (127.0.0.1:8204)')}</h3>
          <table className="amr-table amr-api">
            <tbody>
              {ENDPOINTS.map(([a, b]) => (
                <tr key={a}>
                  <td className="mono">{a}</td>
                  <td>{b}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3>
            {t('amr.g.example', 'Example: drive to S1 and watch')} <CopyButton text={EXAMPLE_PY} />
          </h3>
          <pre className="amr-code">{EXAMPLE_PY}</pre>
          <p className="amr-hint">
            {t('amr.g.curl', 'Or from a shell:')} <code>{`curl -X POST localhost:8204/api/v0/goal -H 'Content-Type: application/json' -d '{"station":"S2"}'`}</code>
          </p>
          <p className="amr-hint muted">
            {t(
              'amr.g.diff',
              'What differs from a real robot: the floor is 2D and perfect, the LiDAR sees obstacles as flat shapes, and Wi-Fi loss stops the robot at once. Robot dimensions and limits are placeholders until AMR600 data is available.',
            )}
          </p>
        </div>
      </div>
    </section>
  );
}
