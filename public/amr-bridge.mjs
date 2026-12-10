#!/usr/bin/env node
/**
 * AMR bridge — the virtual AMR600 for the AMR class: a 2D world and the robot in it.
 *
 * The simulation runs HERE, not in the page, so other programs can talk to the
 * virtual robot as they would to the real one, with the browser closed. The
 * workspace only draws what this bridge reports.
 *
 *   PROVISIONAL — the AMR600 interface specification does not exist yet. The robot
 *   API below (/api/v0, HTTP + WebSocket JSON) is a stand-in, kept in one section
 *   (the "provisional robot API") so it can be swapped for the AMR600's own interface
 *   or rosbridge without touching the simulation core. The robot parameters in
 *   ROBOT are reference values, not AMR600 data.
 *
 *   node amr-bridge.mjs                    127.0.0.1:8204
 *   node amr-bridge.mjs --http-port 8304   or AMR_HTTP_PORT=8304
 *   node amr-bridge.mjs --allow-origin https://lab.example.com
 *   node amr-bridge.mjs --check            self-check, then exit
 *
 * It listens on 127.0.0.1 only and answers only pages from this site or
 * localhost (programs and curl send no Origin and are always served).
 */
import http from 'node:http';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// =====================================================================================
// Robot parameters — PROVISIONAL reference values: replace with AMR600 data.
// =====================================================================================

export const ROBOT = {
  label: 'PROVISIONAL — replace with AMR600 data',
  length: 1.075, // m
  width: 0.73, // m
  maxSpeed: 1.0, // m/s
  maxReverse: 0.3, // m/s
  accel: 0.5, // m/s²
  decel: 1.0, // m/s², braking used for the stopping distance
  maxTurn: 1.0, // rad/s
  turnAccel: 2.0, // rad/s²
  lidar: { range: 15, fovDeg: 270, stepDeg: 2, x: 0.45, noise: 0.01 }, // mounted at the front, facing forward
  safety: {
    stop: 0.2, // m beyond the braking distance
    warn: 0.6, // m beyond the stop zone
    warnPerSpeed: 0.8, // m per m/s, added to the warning zone
    nearFieldFrom: 1.0, // m from a trolley station where the near field set takes over
    nearStop: 0.05, // m, the near field set's stop zone (no slow zone; speed is capped at warnSpeed)
    side: 0.1, // m each side of the body
    warnSpeed: 0.3, // m/s inside the warning zone
    waitTimeout: 30, // s waiting for a clear path before the task fails
  },
  battery: { perMeter: 0.05, perHour: 2, chargePerMin: 1.5, low: 20 }, // %
  trolley: { length: 1.2, width: 0.8, gap: 0.15, speedFactor: 0.6, decelFactor: 0.6, minRadius: 1.2, batteryFactor: 1.3, planMargin: 0.6 },
  localization: { noiseXY: 0.02, noiseDeg: 0.5, relocTolerance: 0.5, relocToleranceDeg: 20 },
  teleopTimeout: 0.5, // s without a command and teleop stops (dead man)
};

// =====================================================================================
// Geometry helpers
// =====================================================================================

const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const hypot = Math.hypot;
const DEG = Math.PI / 180;

/** Seeded PRNG, so the check is repeatable. */
function rng(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** Distance along a ray to an oriented rectangle {x, y, w, h, theta} (centre, size), or Infinity. */
function rayRect(ox, oy, dx, dy, r) {
  const c = Math.cos(-r.theta);
  const s = Math.sin(-r.theta);
  const lx = (ox - r.x) * c - (oy - r.y) * s;
  const ly = (ox - r.x) * s + (oy - r.y) * c;
  const ldx = dx * c - dy * s;
  const ldy = dx * s + dy * c;
  let t0 = -Infinity;
  let t1 = Infinity;
  for (const [o, d, half] of [
    [lx, ldx, r.w / 2],
    [ly, ldy, r.h / 2],
  ]) {
    if (Math.abs(d) < 1e-12) {
      if (o < -half || o > half) return Infinity;
    } else {
      let a = (-half - o) / d;
      let b = (half - o) / d;
      if (a > b) [a, b] = [b, a];
      t0 = Math.max(t0, a);
      t1 = Math.min(t1, b);
    }
  }
  if (t0 > t1 || t1 < 0) return Infinity;
  return t0 >= 0 ? t0 : Infinity;
}

function rayCircle(ox, oy, dx, dy, c) {
  const fx = ox - c.x;
  const fy = oy - c.y;
  const b = fx * dx + fy * dy;
  const cc = fx * fx + fy * fy - c.r * c.r;
  const disc = b * b - cc;
  if (disc < 0) return Infinity;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : Infinity;
}

const inRect = (px, py, r) => {
  const c = Math.cos(-r.theta);
  const s = Math.sin(-r.theta);
  const lx = (px - r.x) * c - (py - r.y) * s;
  const ly = (px - r.x) * s + (py - r.y) * c;
  return Math.abs(lx) <= r.w / 2 && Math.abs(ly) <= r.h / 2;
};

// =====================================================================================
// Maps: rectangles in metres (x, y = lower-left corner), rasterised to a grid
// =====================================================================================

export const DOJO = {
  name: 'Dojo',
  width: 20,
  height: 12,
  resolution: 0.05,
  walls: [
    [0, 0, 20, 0.15],
    [0, 11.85, 20, 0.15],
    [0, 0, 0.15, 12],
    [19.85, 0, 0.15, 12],
    [7, 7.5, 0.2, 4.35], // a partition with a doorway below it
  ],
  racks: [
    [2.5, 8.6, 3.2, 0.9],
    [2.5, 6.0, 3.2, 0.9],
    [10.0, 8.6, 4.0, 0.9],
    [10.0, 6.0, 4.0, 0.9],
    [16.2, 3.0, 1.0, 4.0],
  ],
  marks: [
    { kind: 'lane', points: [[1.2, 3.0], [18.5, 3.0]] },
    { kind: 'lane', points: [[8.5, 3.0], [8.5, 10.3]] },
    { kind: 'zone', rect: [0.6, 0.4, 3.0, 1.6], label: 'CHARGE' },
    { kind: 'zone', rect: [11.8, 0.4, 3.6, 1.6], label: 'TROLLEYS' },
  ],
  stations: [
    { id: 'S1', name: 'Warehouse', x: 4.0, y: 4.6, theta: 0 },
    { id: 'S2', name: 'Assembly', x: 12.0, y: 3.4, theta: 0 },
    { id: 'S3', name: 'Inspection', x: 15.0, y: 10.3, theta: 0 },
    { id: 'DOCK', name: 'Charger', x: 1.3, y: 1.2, theta: Math.PI, kind: 'dock' },
    { id: 'T1', name: 'Trolley pick-up', x: 13.4, y: 1.2, theta: Math.PI, kind: 'trolley' },
    { id: 'T2', name: 'Trolley drop', x: 11.0, y: 10.675, theta: 0, kind: 'trolley' },
  ],
  // Parked so that a robot standing at T1 has it right behind: 1.075/2 + 0.15 + 1.2/2 = 1.2875 m.
  trolleys: [{ id: 'TR1', x: 14.6875, y: 1.2, theta: Math.PI }],
  start: { x: 2.5, y: 3.0, theta: 0 },
};

export class Grid {
  constructor(width, height, resolution) {
    this.resolution = resolution;
    this.cols = Math.round(width / resolution);
    this.rows = Math.round(height / resolution);
    this.cells = new Uint8Array(this.cols * this.rows);
  }
  idx(cx, cy) {
    return cy * this.cols + cx;
  }
  inside(cx, cy) {
    return cx >= 0 && cy >= 0 && cx < this.cols && cy < this.rows;
  }
  cellOf(x, y) {
    return [Math.floor(x / this.resolution), Math.floor(y / this.resolution)];
  }
  occupiedAt(x, y) {
    const [cx, cy] = this.cellOf(x, y);
    return !this.inside(cx, cy) || this.cells[this.idx(cx, cy)] === 1;
  }
  fillRect(x, y, w, h, v = 1) {
    const r = this.resolution;
    for (let cy = Math.max(0, Math.floor(y / r)); cy < Math.min(this.rows, Math.ceil((y + h) / r)); cy++)
      for (let cx = Math.max(0, Math.floor(x / r)); cx < Math.min(this.cols, Math.ceil((x + w) / r)); cx++) this.cells[this.idx(cx, cy)] = v;
  }
}

export function rasterise(map) {
  const g = new Grid(map.width, map.height, map.resolution);
  if (map.occupancy) {
    const bytes = Buffer.from(map.occupancy, 'base64');
    for (let i = 0; i < g.cells.length && i < bytes.length; i++) g.cells[i] = bytes[i] ? 1 : 0;
  }
  for (const [x, y, w, h] of [...(map.walls ?? []), ...(map.racks ?? [])]) g.fillRect(x, y, w, h);
  return g;
}

/** Cells within `radius` of an occupied cell become blocked: the robot is planned as a point. */
export function inflate(grid, radius) {
  const out = new Grid(grid.cols * grid.resolution, grid.rows * grid.resolution, grid.resolution);
  const n = Math.ceil(radius / grid.resolution);
  const offsets = [];
  for (let dy = -n; dy <= n; dy++) for (let dx = -n; dx <= n; dx++) if (dx * dx + dy * dy <= n * n) offsets.push([dx, dy]);
  for (let cy = 0; cy < grid.rows; cy++)
    for (let cx = 0; cx < grid.cols; cx++) {
      if (grid.cells[grid.idx(cx, cy)] !== 1) continue;
      for (const [dx, dy] of offsets) {
        const x = cx + dx;
        const y = cy + dy;
        if (out.inside(x, y)) out.cells[out.idx(x, y)] = 1;
      }
    }
  return out;
}

// =====================================================================================
// A* on the inflated grid (8-connected), then line-of-sight shortcuts
// =====================================================================================

export function astar(grid, from, to) {
  const [sx0, sy0] = grid.cellOf(from.x, from.y);
  const [gx, gy] = grid.cellOf(to.x, to.y);
  if (!grid.inside(gx, gy) || grid.cells[grid.idx(gx, gy)] === 1) return null;
  // A start inside the inflated margin (beside a wall, at a station) begins at the nearest free cell.
  let start = null;
  for (let r = 0; r <= 20 && !start; r++)
    for (let dy = -r; dy <= r && !start; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const x = sx0 + dx;
        const y = sy0 + dy;
        if (grid.inside(x, y) && grid.cells[grid.idx(x, y)] === 0) {
          start = [x, y];
          break;
        }
      }
  if (!start) return null;
  const N = grid.cols * grid.rows;
  const g = new Float64Array(N).fill(Infinity);
  const came = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const heap = []; // [f, idx]
  const push = (f, i) => {
    heap.push([f, i]);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heap[p][0] <= heap[k][0]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        k = m;
      }
    }
    return top;
  };
  const h = (x, y) => {
    const dx = Math.abs(x - gx);
    const dy = Math.abs(y - gy);
    return dx + dy + (Math.SQRT2 - 2) * Math.min(dx, dy);
  };
  const s = grid.idx(start[0], start[1]);
  const goal = grid.idx(gx, gy);
  g[s] = 0;
  push(h(start[0], start[1]), s);
  const steps = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
  ];
  while (heap.length) {
    const [, i] = pop();
    if (closed[i]) continue;
    closed[i] = 1;
    if (i === goal) break;
    const cx = i % grid.cols;
    const cy = (i - cx) / grid.cols;
    for (const [dx, dy, cost] of steps) {
      const x = cx + dx;
      const y = cy + dy;
      if (!grid.inside(x, y)) continue;
      const j = grid.idx(x, y);
      if (grid.cells[j] === 1 || closed[j]) continue;
      // No corner cutting between two blocked cells.
      if (dx && dy && (grid.cells[grid.idx(cx + dx, cy)] === 1 || grid.cells[grid.idx(cx, cy + dy)] === 1)) continue;
      const ng = g[i] + cost;
      if (ng < g[j]) {
        g[j] = ng;
        came[j] = i;
        push(ng + h(x, y), j);
      }
    }
  }
  if (g[goal] === Infinity) return null;
  const cells = [];
  for (let i = goal; i !== -1; i = came[i]) cells.push(i);
  cells.reverse();
  const r = grid.resolution;
  const pts = cells.map((i) => {
    const cx = i % grid.cols;
    return [(cx + 0.5) * r, ((i - cx) / grid.cols + 0.5) * r];
  });
  pts[pts.length - 1] = [to.x, to.y];
  return shortcut(grid, pts);
}

function lineFree(grid, a, b) {
  const d = hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.ceil(d / (grid.resolution / 2));
  for (let k = 0; k <= n; k++) {
    const t = n ? k / n : 0;
    if (grid.occupiedAt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
}

function shortcut(grid, pts) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  let i = 0;
  while (i < pts.length - 1) {
    let j = pts.length - 1;
    while (j > i + 1 && !lineFree(grid, pts[i], pts[j])) j--;
    out.push(pts[j]);
    i = j;
  }
  return out;
}

// =====================================================================================
// The world: map, robot, obstacles, trolleys, missions, faults
// =====================================================================================

/** Braking distance from speed v, longer with a trolley (A-10). */
export function stoppingDistance(v, hooked) {
  const decel = ROBOT.decel * (hooked ? ROBOT.trolley.decelFactor : 1);
  return (v * v) / (2 * decel);
}

/** Safety zone lengths ahead of the front bumper for the current speed (A-08). */
export function safetyZones(v, hooked) {
  const stop = ROBOT.safety.stop + stoppingDistance(Math.max(0, v), hooked);
  const warn = stop + ROBOT.safety.warn + ROBOT.safety.warnPerSpeed * Math.max(0, v);
  return { stop, warn };
}

const MAX_EVENTS = 400;

export class World {
  constructor({ seed = 1 } = {}) {
    this.random = rng(seed);
    this.loadMap(structuredClone(DOJO));
  }

  // --- map ------------------------------------------------------------------------------

  loadMap(map) {
    this.map = map;
    this.grid = rasterise(map);
    this.built = null; // occupancy from scans: 0 unknown, 1 free, 2 occupied (log-odds kept apart)
    this.logOdds = null;
    this.savedMap = null;
    this.mapping = false;
    this.mapVersion = (this.mapVersion ?? 0) + 1;
    this.builtVersion = 0;
    this.inflated = new Map();
    this.obstacles = [];
    this.trolleys = (map.trolleys ?? []).map((t) => ({ ...t, w: ROBOT.trolley.length, h: ROBOT.trolley.width, hooked: false }));
    this.t = 0;
    this.distance = 0;
    const s = map.start ?? { x: 1, y: 1, theta: 0 };
    this.robot = {
      x: s.x,
      y: s.y,
      theta: s.theta,
      v: 0,
      w: 0,
      battery: 85,
      charging: false,
      estop: false,
      trolley: null, // id of the hooked trolley
      lost: false,
      bumped: false,
    };
    this.est = { dx: 0, dy: 0, dt: 0 };
    this.faults = { wifi: false, localization: false, docking: false };
    this.teleop = null; // { v, w, at }
    this.task = null; // navigation / docking / undocking
    this.safety = { level: 'clear', held: false, stop: 0, warn: 0, since: null };
    this.events = [];
    this.eventSeq = 0;
    this.missions = structuredClone(DEFAULT_MISSIONS);
    this.queue = []; // runs waiting to start
    this.run = null; // the run in progress
    this.runs = []; // finished runs, for the log
    this.runSeq = 0;
    this.scan = this.lidar();
  }

  /** Grid the planner uses: the map saved from mapping, or the loaded map. */
  navGrid() {
    return this.savedMap ?? this.grid;
  }

  /** The planning grid: the map plus the parked trolleys (known objects, unlike people and pallets), inflated. */
  inflatedFor(hooked) {
    const parked = this.trolleys.filter((t) => !t.hooked);
    const sig = parked.map((t) => `${t.x.toFixed(2)},${t.y.toFixed(2)},${t.theta.toFixed(2)}`).join(';');
    const key = `${hooked ? 't' : 'r'}:${this.mapVersion}:${this.savedMap ? 's' : 'm'}:${sig}`;
    if (!this.inflated.has(key)) {
      const base = this.navGrid();
      const g = new Grid(base.cols * base.resolution, base.rows * base.resolution, base.resolution);
      g.cells.set(base.cells);
      for (const t of parked) {
        const c = Math.abs(Math.cos(t.theta));
        const sn = Math.abs(Math.sin(t.theta));
        const hw = (t.w * c + t.h * sn) / 2;
        const hh = (t.w * sn + t.h * c) / 2;
        g.fillRect(t.x - hw, t.y - hh, 2 * hw, 2 * hh);
      }
      // With a trolley the margin is wider: it cannot turn on the spot and it cuts corners.
      const radius = hooked ? Math.max(ROBOT.width, ROBOT.trolley.width) / 2 + ROBOT.trolley.planMargin : ROBOT.width / 2 + 0.1;
      if (this.inflated.size > 8) this.inflated.clear();
      this.inflated.set(key, inflate(g, radius));
    }
    return this.inflated.get(key);
  }

  station(id) {
    return this.map.stations.find((s) => s.id === id) ?? null;
  }

  log(kind, message, data = {}) {
    const e = { seq: ++this.eventSeq, t: +this.t.toFixed(2), at: new Date().toISOString(), kind, message, ...data };
    this.events.push(e);
    if (this.events.length > MAX_EVENTS) this.events.shift();
    return e;
  }

  // --- what the robot believes ----------------------------------------------------------

  /** Estimated pose: the true pose with small, slowly wandering noise; null once localization is lost. */
  estimate() {
    if (this.robot.lost) return null;
    return { x: this.robot.x + this.est.dx, y: this.robot.y + this.est.dy, theta: wrap(this.robot.theta + this.est.dt) };
  }

  relocalize(pose) {
    const L = ROBOT.localization;
    const off = hypot(pose.x - this.robot.x, pose.y - this.robot.y);
    const dth = Math.abs(wrap((pose.theta ?? this.robot.theta) - this.robot.theta));
    if (this.faults.localization) return { ok: false, error: 'localization fault is active — clear it first' };
    if (off > L.relocTolerance || dth > L.relocToleranceDeg * DEG)
      return { ok: false, error: `the scan does not match the map at that pose (${off.toFixed(2)} m, ${(dth / DEG).toFixed(0)}° off)` };
    this.robot.lost = false;
    this.est = { dx: 0, dy: 0, dt: 0 };
    this.log('localization', 'Relocalized');
    return { ok: true };
  }

  // --- footprint and collisions ------------------------------------------------------------

  footprints(pose = this.robot) {
    const out = [{ x: pose.x, y: pose.y, w: ROBOT.length, h: ROBOT.width, theta: pose.theta }];
    if (this.robot.trolley) out.push(this.trolleyPose(pose, pose.phi));
    return out;
  }

  /**
   * Where a hooked trolley sits: it pivots on a hitch at the robot's rear and trails
   * behind it like a trailer, its heading `phi` following the robot's (see step()).
   */
  trolleyPose(pose = this.robot, phi = this.robot.trolleyTheta ?? pose.theta) {
    const hx = pose.x - (ROBOT.length / 2) * Math.cos(pose.theta);
    const hy = pose.y - (ROBOT.length / 2) * Math.sin(pose.theta);
    const back = ROBOT.trolley.gap + ROBOT.trolley.length / 2;
    return { x: hx - back * Math.cos(phi), y: hy - back * Math.sin(phi), w: ROBOT.trolley.length, h: ROBOT.trolley.width, theta: phi };
  }

  shapes() {
    const out = this.obstacles.map((o) => (o.kind === 'person' ? { circle: true, x: o.x, y: o.y, r: o.r } : { x: o.x, y: o.y, w: o.w, h: o.h, theta: o.theta ?? 0 }));
    for (const t of this.trolleys) if (!t.hooked) out.push({ x: t.x, y: t.y, w: t.w, h: t.h, theta: t.theta });
    return out;
  }

  pointBlocked(px, py, shapes) {
    if (this.grid.occupiedAt(px, py)) return true;
    for (const s of shapes) if (s.circle ? hypot(px - s.x, py - s.y) <= s.r : inRect(px, py, s)) return true;
    return false;
  }

  collides(pose) {
    const shapes = this.shapes();
    const step = this.grid.resolution;
    for (const f of this.footprints(pose)) {
      const c = Math.cos(f.theta);
      const s = Math.sin(f.theta);
      for (let lx = -f.w / 2; lx <= f.w / 2 + 1e-9; lx += step)
        for (let ly = -f.h / 2; ly <= f.h / 2 + 1e-9; ly += step) {
          const edge = Math.abs(lx) > f.w / 2 - step || Math.abs(ly) > f.h / 2 - step;
          if (!edge) continue; // the border is enough at this resolution
          if (this.pointBlocked(f.x + lx * c - ly * s, f.y + lx * s + ly * c, shapes)) return true;
        }
    }
    return false;
  }

  // --- LiDAR (A-03) -----------------------------------------------------------------------

  lidarOrigin(pose = this.robot) {
    return { x: pose.x + ROBOT.lidar.x * Math.cos(pose.theta), y: pose.y + ROBOT.lidar.x * Math.sin(pose.theta) };
  }

  lidar() {
    const L = ROBOT.lidar;
    const o = this.lidarOrigin();
    const shapes = this.shapes();
    const n = Math.round(L.fovDeg / L.stepDeg) + 1;
    const angleMin = (-L.fovDeg / 2) * DEG;
    const ranges = new Array(n);
    const step = this.grid.resolution / 2;
    for (let k = 0; k < n; k++) {
      const a = this.robot.theta + angleMin + k * L.stepDeg * DEG;
      const dx = Math.cos(a);
      const dy = Math.sin(a);
      let best = L.range;
      for (let d = 0; d < best; d += step) {
        if (this.grid.occupiedAt(o.x + dx * d, o.y + dy * d)) {
          best = d;
          break;
        }
      }
      for (const s of shapes) best = Math.min(best, s.circle ? rayCircle(o.x, o.y, dx, dy, s) : rayRect(o.x, o.y, dx, dy, s));
      ranges[k] = best >= L.range ? L.range : +(best + (this.random() - 0.5) * 2 * L.noise).toFixed(3);
    }
    return { angleMin, angleStep: L.stepDeg * DEG, range: L.range, ranges };
  }

  // --- mapping (A-04) ---------------------------------------------------------------------

  startMapping() {
    const g = this.grid;
    this.built = new Uint8Array(g.cols * g.rows);
    this.logOdds = new Float32Array(g.cols * g.rows);
    this.mapping = true;
    this.builtVersion++;
    this.log('mapping', 'Mapping started: drive the robot around');
  }

  stopMapping(save) {
    this.mapping = false;
    if (save && this.built) {
      const g = new Grid(this.map.width, this.map.height, this.map.resolution);
      // Unknown space is not driven through: only what the scans saw free is free.
      for (let i = 0; i < g.cells.length; i++) g.cells[i] = this.built[i] === 1 ? 0 : 1;
      this.savedMap = g;
      this.inflated.clear();
      this.log('mapping', 'Map saved: navigation now plans on the scanned map');
    } else this.log('mapping', 'Mapping stopped');
  }

  discardSavedMap() {
    this.savedMap = null;
    this.inflated.clear();
  }

  integrateScan() {
    const pose = this.estimate();
    if (!pose || !this.built) return;
    const g = this.grid;
    const o = this.lidarOrigin(pose);
    const { angleMin, angleStep, ranges, range } = this.scan;
    const touch = (x, y, delta) => {
      const [cx, cy] = g.cellOf(x, y);
      if (!g.inside(cx, cy)) return;
      const i = g.idx(cx, cy);
      this.logOdds[i] = clamp(this.logOdds[i] + delta, -4, 4);
      this.built[i] = this.logOdds[i] > 0.6 ? 2 : this.logOdds[i] < -0.6 ? 1 : this.built[i] && Math.abs(this.logOdds[i]) <= 0.6 ? this.built[i] : 0;
    };
    for (let k = 0; k < ranges.length; k++) {
      const a = pose.theta + angleMin + k * angleStep;
      const r = Math.min(ranges[k], 8); // far returns are too sparse to map from
      for (let d = 0; d < r - g.resolution; d += g.resolution) touch(o.x + Math.cos(a) * d, o.y + Math.sin(a) * d, -0.4);
      if (ranges[k] < range && ranges[k] <= 8) touch(o.x + Math.cos(a) * ranges[k], o.y + Math.sin(a) * ranges[k], 0.9);
    }
    this.builtVersion++;
  }

  // --- commands -------------------------------------------------------------------------

  /** Why the robot cannot take a motion command now, or null. */
  blockedReason() {
    if (this.robot.estop) return 'e-stop is engaged — reset it first';
    if (this.robot.lost) return 'localization is lost — relocalize first';
    if (this.robot.battery <= 0) return 'the battery is empty';
    return null;
  }

  setTeleop(v, w) {
    const why = this.blockedReason();
    if (why) return { ok: false, error: why };
    if (this.run) return { ok: false, error: 'a mission is running — cancel it first' };
    this.task = null;
    this.undockIfCharging();
    this.teleop = { v: clamp(+v || 0, -ROBOT.maxReverse, ROBOT.maxSpeed), w: clamp(+w || 0, -ROBOT.maxTurn, ROBOT.maxTurn), at: this.t };
    return { ok: true };
  }

  undockIfCharging() {
    if (this.robot.charging) {
      this.robot.charging = false;
      this.log('dock', 'Left the charger');
    }
  }

  /** Plans to a pose and starts driving there. */
  goTo(goal, { purpose = 'goal', onDone = null, nearField = false } = {}) {
    const why = this.blockedReason();
    if (why) return { ok: false, error: why };
    const est = this.estimate();
    const path = astar(this.inflatedFor(!!this.robot.trolley), est, goal);
    if (!path) {
      this.log('nav', `No path to (${goal.x.toFixed(2)}, ${goal.y.toFixed(2)})`, { level: 'error' });
      return { ok: false, error: 'no path to the goal' };
    }
    this.teleop = null;
    this.undockIfCharging();
    this.task = { kind: 'nav', goal, path, idx: 0, purpose, onDone, nearField, aligning: false, blockedFor: 0 };
    this.log('nav', `Driving to (${goal.x.toFixed(2)}, ${goal.y.toFixed(2)})${purpose !== 'goal' ? ` for ${purpose}` : ''} — ${path.length} waypoints`);
    return { ok: true, path };
  }

  goToStation(id, opts = {}) {
    const s = this.station(id);
    if (!s) return { ok: false, error: `no station ${id}` };
    if (s.kind === 'dock') return this.dock(opts);
    // A trolley station is approached with the near field set: the trolley is meant to be right there.
    return this.goTo({ x: s.x, y: s.y, theta: s.theta }, { purpose: opts.purpose ?? id, onDone: opts.onDone, nearField: s.kind === 'trolley' });
  }

  cancel(reason = 'cancelled') {
    if (this.task) this.finishTask(false, reason);
    this.teleop = null;
  }

  finishTask(ok, reason) {
    const task = this.task;
    this.task = null;
    if (!task) return;
    this.log(task.kind === 'dock' ? 'dock' : 'nav', ok ? `Arrived (${task.purpose})` : `Stopped: ${reason}`, ok ? {} : { level: 'error' });
    task.onDone?.(ok, reason);
  }

  estopSet(engaged) {
    if (engaged && !this.robot.estop) {
      this.robot.estop = true;
      this.teleop = null;
      if (this.task) this.finishTask(false, 'e-stop');
      this.log('safety', 'E-stop engaged', { level: 'error' });
    }
    return { ok: true };
  }

  reset() {
    if (this.robot.estop) this.log('safety', 'E-stop reset');
    this.robot.estop = false;
    this.robot.bumped = false;
    return { ok: true };
  }

  // --- docking (A-09) -----------------------------------------------------------------------

  dock(opts = {}) {
    const d = this.map.stations.find((s) => s.kind === 'dock');
    if (!d) return { ok: false, error: 'this map has no charger' };
    if (this.robot.trolley) return { ok: false, error: 'unhook the trolley before docking' };
    // Approach point 1 m in front of the charger, then straight in.
    const pre = { x: d.x - Math.cos(d.theta) * 1.0, y: d.y - Math.sin(d.theta) * 1.0, theta: d.theta };
    return this.goTo(pre, {
      purpose: 'docking',
      onDone: (ok, reason) => {
        if (!ok) return opts.onDone?.(false, reason);
        this.task = { kind: 'dock', purpose: 'docking', target: d, onDone: opts.onDone, from: { x: this.robot.x, y: this.robot.y } };
      },
    });
  }

  undock() {
    if (!this.robot.charging) return { ok: false, error: 'not docked' };
    this.robot.charging = false;
    this.task = { kind: 'undock', purpose: 'undocking', from: { x: this.robot.x, y: this.robot.y } };
    this.log('dock', 'Undocking');
    return { ok: true };
  }

  // --- trolley (A-10) -------------------------------------------------------------------------

  hook() {
    if (this.robot.trolley) return { ok: false, error: 'a trolley is already hooked' };
    if (Math.abs(this.robot.v) > 0.02) return { ok: false, error: 'stop before hooking' };
    const want = this.trolleyPose(this.robot, this.robot.theta);
    const t = this.trolleys.find((tr) => !tr.hooked && hypot(tr.x - want.x, tr.y - want.y) < 0.35 && Math.abs(wrap(tr.theta - this.robot.theta)) < 20 * DEG);
    if (!t) return { ok: false, error: 'no trolley behind the robot to hook' };
    t.hooked = true;
    this.robot.trolley = t.id;
    this.robot.trolleyTheta = t.theta;
    this.log('trolley', `Hooked ${t.id}`);
    return { ok: true };
  }

  unhook() {
    const t = this.trolleys.find((tr) => tr.id === this.robot.trolley);
    if (!t) return { ok: false, error: 'no trolley is hooked' };
    if (Math.abs(this.robot.v) > 0.02) return { ok: false, error: 'stop before unhooking' };
    Object.assign(t, this.trolleyPose(), { w: ROBOT.trolley.length, h: ROBOT.trolley.width, hooked: false });
    this.robot.trolley = null;
    this.log('trolley', `Unhooked ${t.id}`);
    return { ok: true };
  }

  // --- missions (A-06, A-13) -------------------------------------------------------------------

  startMission(id, { repeat = 1, intervalS = 0, autoAcceptS = 0 } = {}) {
    const m = this.missions.find((x) => x.id === id);
    if (!m) return { ok: false, error: `no mission ${id}` };
    repeat = clamp(Math.round(repeat) || 1, 1, 100);
    for (let k = 0; k < repeat; k++)
      this.queue.push({
        id: ++this.runSeq,
        mission: m.id,
        name: m.name,
        steps: structuredClone(m.steps),
        notBefore: this.t + k * Math.max(0, intervalS),
        autoAcceptS: Math.max(0, autoAcceptS),
        of: `${k + 1}/${repeat}`,
      });
    this.log('mission', `Queued ${m.name} ×${repeat}${intervalS ? ` every ${intervalS} s` : ''}`);
    return { ok: true, queued: repeat };
  }

  cancelMissions() {
    const n = this.queue.length;
    this.queue = [];
    if (this.run) this.endRun('cancelled', 'cancelled by the operator');
    this.cancel('mission cancelled');
    return { ok: true, dropped: n };
  }

  accept(station) {
    const r = this.run;
    if (!r || r.state !== 'waiting') return { ok: false, error: 'the robot is not waiting for an accept' };
    const step = r.steps[r.step];
    if (station && station !== step.station) return { ok: false, error: `the robot waits at ${step.station}, not ${station}` };
    this.log('mission', `Accepted at ${step.station}`);
    this.nextStep();
    return { ok: true };
  }

  beginRun(run) {
    this.run = { ...run, state: 'running', step: 0, startedT: this.t, startedAt: new Date().toISOString(), distance0: this.distance, stops: 0, waitS: 0 };
    this.log('mission', `Mission ${run.name} (${run.of}) started`, { run: run.id });
    this.doStep();
  }

  doStep() {
    const r = this.run;
    const step = r.steps[r.step];
    if (!step) return this.endRun('done');
    r.state = 'running';
    const arrived = (ok, reason) => {
      if (this.run !== r) return;
      if (!ok) return this.endRun('failed', reason);
      if (step.action === 'accept') {
        r.state = 'waiting';
        r.waitingSince = this.t;
        this.log('mission', `Waiting at ${step.station} — press accept`, { run: r.id });
      } else if (step.action === 'hook' || step.action === 'unhook') {
        const res = step.action === 'hook' ? this.hook() : this.unhook();
        if (!res.ok) return this.endRun('failed', res.error);
        this.nextStep();
      } else this.nextStep();
    };
    const res = this.goToStation(step.station, { onDone: arrived, purpose: `${r.name} · ${step.station}` });
    if (!res.ok) this.endRun('failed', res.error);
  }

  nextStep() {
    this.run.step++;
    this.doStep();
  }

  endRun(result, reason = '') {
    const r = this.run;
    if (!r) return;
    this.run = null;
    const row = {
      id: r.id,
      mission: r.mission,
      name: r.name,
      of: r.of,
      startedAt: r.startedAt,
      endedAt: new Date().toISOString(),
      cycleS: +(this.t - r.startedT).toFixed(1),
      result,
      reason,
      stops: r.stops,
      waitS: +r.waitS.toFixed(1),
      distanceM: +(this.distance - r.distance0).toFixed(2),
      stepsDone: r.step,
      steps: r.steps.length,
    };
    this.runs.push(row);
    if (this.runs.length > 500) this.runs.shift();
    this.log('mission', `Mission ${r.name} (${r.of}) ${result}${reason ? `: ${reason}` : ''} — ${row.cycleS} s`, { run: r.id, level: result === 'done' ? 'ok' : 'error' });
    if (result !== 'done' && this.task) this.cancel(reason);
  }

  // --- faults (A-12) ------------------------------------------------------------------------

  setFault(name, on) {
    if (!(name in this.faults)) return { ok: false, error: `unknown fault ${name}` };
    if (this.faults[name] === on) return { ok: true };
    this.faults[name] = on;
    this.log('fault', `${name} ${on ? 'fault injected' : 'cleared'}`, { level: on ? 'error' : 'ok' });
    if (name === 'localization' && on) {
      this.robot.lost = true;
      this.teleop = null;
      this.log('localization', 'Localization lost — the robot stops; relocalize it', { level: 'error' });
    }
    if (name === 'wifi' && on) this.teleop = null;
    return { ok: true };
  }

  // --- one simulation step ------------------------------------------------------------------

  step(dt) {
    const R = this.robot;
    this.t += dt;
    const hooked = !!R.trolley;

    // Localization: a small wandering error, or none at all once lost.
    const L = ROBOT.localization;
    const walk = (cur, sigma) => clamp(cur * 0.98 + (this.random() - 0.5) * sigma * 0.4, -2 * sigma, 2 * sigma);
    this.est = { dx: walk(this.est.dx, L.noiseXY), dy: walk(this.est.dy, L.noiseXY), dt: walk(this.est.dt, L.noiseDeg * DEG) };

    // What the robot wants to do.
    let vCmd = 0;
    let wCmd = 0;
    const hold = R.estop || R.lost || this.faults.wifi || R.battery <= 0;
    if (!hold) {
      if (this.teleop) {
        if (this.t - this.teleop.at > ROBOT.teleopTimeout) this.teleop = null;
        else ({ v: vCmd, w: wCmd } = this.teleop);
      } else if (this.task) [vCmd, wCmd] = this.follow(dt);
    }

    // Safety fields from the scan (A-07, A-08): slow in the warning zone, stop in the stop zone.
    // Field switching: the last metre to a trolley station uses the small near-field set, as AMRs do when docking.
    const T = this.task;
    const near = T?.kind === 'nav' && T.nearField && hypot(T.goal.x - R.x, T.goal.y - R.y) < ROBOT.safety.nearFieldFrom;
    const zones = near ? { stop: ROBOT.safety.nearStop, warn: ROBOT.safety.nearStop } : safetyZones(R.v, hooked);
    const level = this.fieldLevel(zones);
    const forward = vCmd > 0;
    // Held: the stop field is what keeps the robot from driving on (turning on the spot is not held).
    const held = level === 'stop' && forward;
    if (held !== this.safety.held) {
      if (held) {
        this.log('safety', 'Obstacle in the stop zone — stopping', { level: 'warn' });
        if (this.run) this.run.stops++;
      } else if (level !== 'stop') this.log('safety', 'Path clear — resuming');
      this.safety.since = this.t;
    }
    this.safety = { level, held, stop: zones.stop, warn: zones.warn, since: this.safety.since };
    if (held) vCmd = 0;
    if (level === 'warn' && forward) vCmd = Math.min(vCmd, ROBOT.safety.warnSpeed);
    if (near) vCmd = Math.min(vCmd, ROBOT.safety.warnSpeed); // the near field set only holds at creeping speed
    if (this.run && held && this.task) this.run.waitS += dt;

    // Limits: speed, acceleration, and the trolley's turning radius.
    const vMax = ROBOT.maxSpeed * (hooked ? ROBOT.trolley.speedFactor : 1);
    vCmd = clamp(vCmd, -ROBOT.maxReverse, vMax);
    wCmd = clamp(wCmd, -ROBOT.maxTurn, ROBOT.maxTurn);
    const braking = Math.abs(vCmd) < Math.abs(R.v) || Math.sign(vCmd) !== Math.sign(R.v);
    const a = braking ? ROBOT.decel * (hooked ? ROBOT.trolley.decelFactor : 1) : ROBOT.accel;
    R.v += clamp(vCmd - R.v, -a * dt, a * dt);
    R.w += clamp(wCmd - R.w, -ROBOT.turnAccel * dt, ROBOT.turnAccel * dt);
    if (hooked) {
      const wMax = Math.abs(R.v) / ROBOT.trolley.minRadius;
      R.w = clamp(R.w, -wMax, wMax);
    }

    // Move, unless the footprint would hit something.
    if (Math.abs(R.v) > 1e-4 || Math.abs(R.w) > 1e-4) {
      const next = { x: R.x + R.v * Math.cos(R.theta) * dt, y: R.y + R.v * Math.sin(R.theta) * dt, theta: wrap(R.theta + R.w * dt) };
      // Trailer: the trolley turns towards the robot's heading as it is pulled.
      if (hooked) next.phi = wrap(R.trolleyTheta + (R.v / (ROBOT.trolley.gap + ROBOT.trolley.length / 2)) * Math.sin(R.theta - R.trolleyTheta) * dt);
      if (this.collides(next)) {
        if (!R.bumped) this.log('safety', 'Bumper contact — stopped', { level: 'error' });
        R.bumped = true;
        R.v = 0;
        R.w = 0;
        if (this.task) this.finishTask(false, 'bumper contact');
      } else {
        const d = hypot(next.x - R.x, next.y - R.y);
        this.distance += d;
        R.x = next.x;
        R.y = next.y;
        R.theta = next.theta;
        if (hooked) R.trolleyTheta = next.phi;
        R.bumped = false;
        R.battery -= d * ROBOT.battery.perMeter * (hooked ? ROBOT.trolley.batteryFactor : 1);
      }
    }

    // Battery: driving and standing (A-09).
    if (R.charging) R.battery = Math.min(100, R.battery + (ROBOT.battery.chargePerMin / 60) * dt);
    else R.battery -= (ROBOT.battery.perHour / 3600) * dt;
    if (R.battery <= 0 && !this.emptyLogged) {
      this.emptyLogged = true;
      this.log('battery', 'Battery empty — the robot stops', { level: 'error' });
      if (this.run) this.endRun('failed', 'battery empty');
    }
    R.battery = clamp(R.battery, 0, 100);
    if (R.battery > 0) this.emptyLogged = false;

    // Waiting for a clear path has a limit.
    if (this.task?.kind === 'nav' && held) {
      this.task.blockedFor += dt;
      if (this.task.blockedFor > ROBOT.safety.waitTimeout) this.finishTask(false, `path blocked for ${ROBOT.safety.waitTimeout} s`);
    } else if (this.task) this.task.blockedFor = 0;

    // Missions: start queued runs, auto-accept when asked to.
    if (!this.run && this.queue.length && this.queue[0].notBefore <= this.t && !hold) this.beginRun(this.queue.shift());
    if (this.run?.state === 'waiting' && this.run.autoAcceptS > 0 && this.t - this.run.waitingSince >= this.run.autoAcceptS) {
      this.log('mission', `Auto-accept after ${this.run.autoAcceptS} s (practice aid)`);
      this.nextStep();
    }
  }

  fieldLevel(zones) {
    const { angleMin, angleStep, ranges, range } = this.scan;
    const front = ROBOT.length / 2;
    const half = ROBOT.width / 2 + ROBOT.safety.side;
    let level = 'clear';
    for (let k = 0; k < ranges.length; k++) {
      if (ranges[k] >= range) continue;
      const a = angleMin + k * angleStep;
      const x = ROBOT.lidar.x + ranges[k] * Math.cos(a);
      const y = ranges[k] * Math.sin(a);
      if (Math.abs(y) > half || x < front) continue;
      if (x <= front + zones.stop) return 'stop';
      if (x <= front + zones.warn) level = 'warn';
    }
    return level;
  }

  /** Pure pursuit along the path, then align; docking drives straight in. Returns [v, w]. */
  follow() {
    const task = this.task;
    const R = this.robot;
    const hooked = !!R.trolley;
    if (task.kind === 'dock' || task.kind === 'undock') {
      const back = task.kind === 'undock';
      const done = hypot(R.x - task.from.x, R.y - task.from.y);
      const length = back ? 0.6 : 1.0;
      if (done >= length - 0.02) {
        if (back) {
          this.task = null;
          this.log('dock', 'Undocked');
          return [0, 0];
        }
        if (this.faults.docking) {
          this.task = { kind: 'undock', purpose: 'backing off', from: { x: R.x, y: R.y } };
          this.log('dock', 'Docking failed — no charging contact; backing off', { level: 'error' });
          task.onDone?.(false, 'docking failed');
          return [0, 0];
        }
        this.task = null;
        R.charging = true;
        this.log('dock', 'Docked — charging');
        task.onDone?.(true);
        return [0, 0];
      }
      return [back ? -0.15 : 0.15, 0];
    }

    const est = this.estimate();
    if (!est) return [0, 0];
    const goal = task.goal;
    const dist = hypot(goal.x - est.x, goal.y - est.y);
    if (task.aligning || dist < 0.08) {
      task.aligning = true;
      // Come to a standstill first: arriving is stopping at the goal, not passing it.
      if (Math.abs(R.v) > 0.02) return [0, 0];
      if (goal.theta === undefined || hooked) {
        this.finishTask(true);
        return [0, 0];
      }
      const err = wrap(goal.theta - est.theta);
      if (Math.abs(err) < 2 * DEG) {
        this.finishTask(true);
        return [0, 0];
      }
      return [0, clamp(1.5 * err, -ROBOT.maxTurn, ROBOT.maxTurn)];
    }
    // Lookahead point: project onto the path from the current segment on, then walk Ld further.
    const Ld = hooked ? 1.0 : 0.6;
    const path = task.path;
    let best = { d: Infinity, seg: task.idx, u: 0 };
    for (let i = task.idx; i < Math.min(path.length - 1, task.idx + 4); i++) {
      const [ax, ay] = path[i];
      const [bx, by] = path[i + 1];
      const len2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1e-9;
      const u = clamp(((est.x - ax) * (bx - ax) + (est.y - ay) * (by - ay)) / len2, 0, 1);
      const d = hypot(ax + u * (bx - ax) - est.x, ay + u * (by - ay) - est.y);
      if (d < best.d) best = { d, seg: i, u };
    }
    task.idx = best.seg;
    let left = Ld;
    let target = path[path.length - 1];
    let [px, py] = [path[best.seg][0] + best.u * (path[best.seg + 1]?.[0] - path[best.seg][0] || 0), path[best.seg][1] + best.u * (path[best.seg + 1]?.[1] - path[best.seg][1] || 0)];
    for (let i = best.seg + 1; i < path.length; i++) {
      const seg = hypot(path[i][0] - px, path[i][1] - py);
      if (seg >= left) {
        const k = left / seg;
        target = [px + (path[i][0] - px) * k, py + (path[i][1] - py) * k];
        break;
      }
      left -= seg;
      [px, py] = path[i];
    }
    const alpha = wrap(Math.atan2(target[1] - est.y, target[0] - est.x) - est.theta);
    if (!hooked && Math.abs(alpha) > 0.6) return [0, clamp(1.5 * alpha, -ROBOT.maxTurn, ROBOT.maxTurn)];
    const look = Math.max(hypot(target[0] - est.x, target[1] - est.y), 0.05);
    // With a trolley it cannot turn on the spot: a target behind means the tightest turn, to
    // whichever side has room for the U-turn — chosen once, so it does not dither.
    const behind = hooked && Math.abs(alpha) > Math.PI / 2;
    if (behind) task.turnSide ??= this.uTurnSide(est, alpha >= 0 ? 1 : -1);
    else task.turnSide = null;
    const kappa = behind ? task.turnSide / ROBOT.trolley.minRadius : (2 * Math.sin(alpha)) / look;
    const vMax = ROBOT.maxSpeed * (hooked ? ROBOT.trolley.speedFactor : 1);
    let v = Math.min(vMax, Math.sqrt(2 * ROBOT.decel * 0.8 * dist) + 0.05);
    if (Math.abs(kappa) > 1e-3) v = Math.min(v, ROBOT.maxTurn / Math.abs(kappa));
    if (hooked) v = Math.max(v, 0.15);
    return [v, kappa * v];
  }

  /** +1 (left) or -1 (right): the side whose minimum-radius U-turn hits the fewest blocked cells. */
  uTurnSide(est, preferred) {
    const grid = this.inflatedFor(false);
    const r = ROBOT.trolley.minRadius * 1.1;
    const blocked = (side) => {
      const cx = est.x - side * r * Math.sin(est.theta);
      const cy = est.y + side * r * Math.cos(est.theta);
      let n = 0;
      for (let b = 0.2; b <= Math.PI; b += 0.2) {
        const h = est.theta + side * b;
        const x = cx + side * r * Math.sin(h);
        const y = cy - side * r * Math.cos(h);
        n += grid.occupiedAt(x, y) + grid.occupiedAt(x + (ROBOT.length / 2) * Math.cos(h), y + (ROBOT.length / 2) * Math.sin(h));
      }
      return n;
    };
    const a = blocked(preferred);
    const b = blocked(-preferred);
    return b < a ? -preferred : preferred;
  }

  // --- snapshots ----------------------------------------------------------------------------

  /** The robot as its own interface reports it: estimated pose only. */
  status() {
    const R = this.robot;
    const est = this.estimate();
    const run = this.run;
    return {
      provisional: true,
      t: +this.t.toFixed(2),
      state: R.estop
        ? 'estop'
        : R.lost
          ? 'localization_lost'
          : R.battery <= 0
            ? 'battery_empty'
            : R.charging
              ? 'charging'
              : this.safety.held
                ? 'blocked'
                : this.task
                  ? this.task.kind === 'nav'
                    ? 'navigating'
                    : this.task.kind
                  : this.teleop
                    ? 'teleop'
                    : 'idle',
      pose: est && { x: +est.x.toFixed(3), y: +est.y.toFixed(3), theta: +est.theta.toFixed(4) },
      velocity: { v: +R.v.toFixed(3), w: +R.w.toFixed(3) },
      battery: +R.battery.toFixed(2),
      charging: R.charging,
      estop: R.estop,
      trolley: R.trolley,
      safety: { level: this.safety.level, stop_zone_m: +this.safety.stop.toFixed(3), warn_zone_m: +this.safety.warn.toFixed(3) },
      goal: this.task?.kind === 'nav' ? this.task.goal : null,
      mapping: this.mapping,
      mission: run && { run: run.id, mission: run.mission, name: run.name, of: run.of, step: run.step, steps: run.steps, state: run.state },
      queued: this.queue.length,
    };
  }

  /** Everything, for the workspace: the truth as well as the robot's belief. */
  world(sinceEvent = 0) {
    return {
      ...this.status(),
      truth: { x: +this.robot.x.toFixed(3), y: +this.robot.y.toFixed(3), theta: +this.robot.theta.toFixed(4) },
      bumped: this.robot.bumped,
      faults: this.faults,
      scan: this.scan,
      path: this.task?.kind === 'nav' ? this.task.path : null,
      obstacles: this.obstacles,
      stations: this.map.stations,
      trolleys: this.trolleys.map((t) => (t.hooked ? { ...t, ...this.trolleyPose() } : t)),
      mapVersion: this.mapVersion,
      builtVersion: this.mapping || this.built ? this.builtVersion : 0,
      savedMap: !!this.savedMap,
      distance: +this.distance.toFixed(2),
      runs: this.runs.slice(-30),
      queue: this.queue.map((q) => ({ id: q.id, name: q.name, of: q.of, in_s: +Math.max(0, q.notBefore - this.t).toFixed(1) })),
      events: this.events.filter((e) => e.seq > sinceEvent),
    };
  }
}

/** Missions of the dojo map; more can be defined through the API. */
export const DEFAULT_MISSIONS = [
  {
    id: 'M1',
    name: 'Line feed: 3 stations',
    steps: [
      { station: 'S1', action: 'accept' },
      { station: 'S2', action: 'accept' },
      { station: 'S3', action: 'accept' },
    ],
  },
  {
    id: 'M2',
    name: 'Tooling trolley',
    steps: [
      { station: 'T1', action: 'hook' },
      { station: 'S2', action: 'accept' },
      { station: 'T2', action: 'unhook' },
    ],
  },
  { id: 'M3', name: 'Go charge', steps: [{ station: 'DOCK', action: 'dock' }] },
];

export function runsCsv(runs) {
  const cell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  const head = ['run', 'mission', 'name', 'of', 'started_at', 'ended_at', 'cycle_time_s', 'result', 'reason', 'safety_stops', 'blocked_wait_s', 'distance_m', 'steps_done', 'steps'];
  const rows = runs.map((r) => [r.id, r.mission, r.name, r.of, r.startedAt, r.endedAt, r.cycleS, r.result, r.reason, r.stops, r.waitS, r.distanceM, r.stepsDone, r.steps]);
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// =====================================================================================
// WebSocket (RFC 6455) — just enough for JSON text messages
// =====================================================================================

function wsAccept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  return socket;
}

function wsSend(socket, text) {
  if (socket.destroyed || socket.writableNeedDrain) return; // a slow client skips frames
  const body = Buffer.from(text);
  let head;
  if (body.length < 126) head = Buffer.from([0x81, body.length]);
  else if (body.length < 65536) head = Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  socket.write(Buffer.concat([head, body]));
}

/** Calls onText for each text message from the client; answers pings, honours close. */
function wsRead(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      const masked = buf[1] & 128;
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (len > 1 << 20) return socket.destroy();
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(need);
      if (op === 8) return socket.end(Buffer.from([0x88, 0]));
      if (op === 9) socket.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
      if (op === 1) onText(data.toString('utf8'));
    }
  });
}

// =====================================================================================
// HTTP: the provisional robot API (/api/v0) and the simulator controls (/sim)
// =====================================================================================

function arg(name) {
  const flag = `--${name}`;
  const at = process.argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (at < 0) return undefined;
  return process.argv[at].includes('=') ? process.argv[at].split('=').slice(1).join('=') : process.argv[at + 1];
}

const EXTRA_ORIGINS = process.argv.flatMap((a, i) =>
  a === '--allow-origin' ? [process.argv[i + 1]] : a.startsWith('--allow-origin=') ? [a.split('=').slice(1).join('=')] : [],
);

export function originAllowed(origin) {
  if (!origin) return true;
  if (EXTRA_ORIGINS.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
    return u.protocol === 'https:' && (u.hostname === 'stchardwaresimulation.pages.dev' || u.hostname.endsWith('.stchardwaresimulation.pages.dev'));
  } catch {
    return false;
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const poseFrom = (b) => {
  const p = { x: num(b?.x), y: num(b?.y) };
  if (Number.isNaN(p.x) || Number.isNaN(p.y)) return null;
  if (b.theta !== undefined && b.theta !== null) {
    p.theta = num(b.theta);
    if (Number.isNaN(p.theta)) return null;
  }
  return p;
};

/**
 * PROVISIONAL robot API — a stand-in until the AMR600 interface is specified.
 * Each route maps one request onto the world; nothing else in the core knows HTTP.
 * Returns [status, body] or null for "not mine".
 */
export function provisionalApi(world, method, route, body) {
  const ok = (r) => (r.ok ? [200, r] : [409, r]);
  const key = `${method} ${route}`;
  switch (key) {
    case 'GET /api/v0/status':
      return [200, world.status()];
    case 'GET /api/v0/scan':
      return [200, { provisional: true, frame: 'lidar', mount_x_m: ROBOT.lidar.x, ...world.scan }];
    case 'GET /api/v0/map': {
      const g = world.navGrid();
      return [
        200,
        {
          provisional: true,
          name: world.map.name,
          resolution: g.resolution,
          width: g.cols,
          height: g.rows,
          origin: [0, 0],
          encoding: 'base64 uint8, row-major from (0,0) upward; 1 = occupied',
          data: Buffer.from(g.cells).toString('base64'),
          stations: world.map.stations,
        },
      ];
    }
    case 'GET /api/v0/robot':
      return [200, { provisional: true, ...ROBOT }];
    case 'POST /api/v0/goal': {
      if (body?.station) return ok(world.goToStation(String(body.station)));
      const p = poseFrom(body);
      if (!p) return [400, { ok: false, error: 'send {"x": m, "y": m, "theta": rad?} or {"station": "S1"}' }];
      return ok(world.goTo(p));
    }
    case 'POST /api/v0/cancel':
      world.cancel('cancelled');
      return [200, { ok: true }];
    case 'POST /api/v0/teleop':
      return ok(world.setTeleop(body?.v, body?.w));
    case 'POST /api/v0/estop':
      return ok(world.estopSet(true));
    case 'POST /api/v0/reset':
      return ok(world.reset());
    case 'POST /api/v0/localization/initialpose': {
      const p = poseFrom(body);
      if (!p) return [400, { ok: false, error: 'send {"x": m, "y": m, "theta": rad}' }];
      return ok(world.relocalize(p));
    }
    case 'POST /api/v0/dock':
      return ok(world.dock());
    case 'POST /api/v0/undock':
      return ok(world.undock());
    case 'POST /api/v0/trolley/hook':
      return ok(world.hook());
    case 'POST /api/v0/trolley/unhook':
      return ok(world.unhook());
    case 'POST /api/v0/mapping/start':
      world.startMapping();
      return [200, { ok: true }];
    case 'POST /api/v0/mapping/stop':
      world.stopMapping(body?.save !== false);
      return [200, { ok: true, saved: !!world.savedMap }];
    case 'GET /api/v0/missions':
      return [200, { provisional: true, missions: world.missions, stations: world.map.stations }];
    case 'POST /api/v0/missions': {
      const steps = Array.isArray(body?.steps) ? body.steps : null;
      const bad = !body?.id || !steps?.length || steps.some((s) => !world.station(s?.station) || !['accept', 'pass', 'hook', 'unhook', 'dock'].includes(s.action ?? 'pass'));
      if (bad) return [400, { ok: false, error: 'send {"id", "name", "steps": [{"station": "S1", "action": "accept|pass|hook|unhook|dock"}]} with known stations' }];
      const m = { id: String(body.id), name: String(body.name ?? body.id), steps: steps.map((s) => ({ station: s.station, action: s.action ?? 'pass' })) };
      world.missions = [...world.missions.filter((x) => x.id !== m.id), m];
      return [200, { ok: true, mission: m }];
    }
    case 'POST /api/v0/missions/start':
      return ok(world.startMission(String(body?.mission ?? ''), { repeat: num(body?.repeat) || 1, intervalS: num(body?.interval_s) || 0, autoAcceptS: num(body?.auto_accept_s) || 0 }));
    case 'POST /api/v0/missions/accept':
      return ok(world.accept(body?.station ? String(body.station) : undefined));
    case 'POST /api/v0/missions/cancel':
      return ok(world.cancelMissions());
    case 'GET /api/v0/missions/runs':
      return [200, { provisional: true, runs: world.runs }];
    default:
      return null;
  }
}

/** Simulator controls for the workspace — not part of any robot's interface. */
function simApi(world, sim, method, route, body) {
  const key = `${method} ${route}`;
  switch (key) {
    case 'GET /sim/world':
      return [200, { instanceId: sim.instanceId, speed: sim.speed, ...world.world(Number(body?.since) || 0) }];
    case 'GET /sim/map': {
      return [200, { ...world.map, occupancy: Buffer.from(world.grid.cells).toString('base64'), cols: world.grid.cols, rows: world.grid.rows, version: world.mapVersion, robot: ROBOT }];
    }
    case 'GET /sim/built': {
      const g = world.savedMap;
      return [
        200,
        {
          version: world.builtVersion,
          cols: world.grid.cols,
          rows: world.grid.rows,
          resolution: world.grid.resolution,
          mapping: world.mapping,
          built: world.built ? Buffer.from(world.built).toString('base64') : null,
          saved: g ? Buffer.from(g.cells).toString('base64') : null,
        },
      ];
    }
    case 'POST /sim/map': {
      const m = body;
      if (!(m?.width > 1 && m?.height > 1 && m?.resolution >= 0.02 && m?.resolution <= 0.5) || m.width * m.height / (m.resolution * m.resolution) > 2_000_000)
        return [400, { ok: false, error: 'a map needs width and height in metres and a resolution of 0.02–0.5 m, at most 2 million cells' }];
      const map = {
        name: String(m.name ?? 'Imported map'),
        width: m.width,
        height: m.height,
        resolution: m.resolution,
        occupancy: m.occupancy,
        walls: m.walls ?? [],
        racks: m.racks ?? [],
        marks: m.marks ?? [],
        stations: m.stations ?? [],
        trolleys: m.trolleys ?? [],
        start: poseFrom(m.start) ? { theta: 0, ...poseFrom(m.start) } : { x: m.width / 2, y: m.height / 2, theta: 0 },
      };
      world.loadMap(map);
      world.log('map', `Map loaded: ${map.name}`);
      return [200, { ok: true }];
    }
    case 'POST /sim/map/default':
      world.loadMap(structuredClone(DOJO));
      world.log('map', 'Dojo map loaded');
      return [200, { ok: true }];
    case 'POST /sim/map/discard-saved':
      world.discardSavedMap();
      world.log('mapping', 'Navigation plans on the loaded map again');
      return [200, { ok: true }];
    case 'POST /sim/stations': {
      const p = poseFrom(body);
      const id = String(body?.id ?? '').trim();
      const kind = ['station', 'dock', 'trolley'].includes(body?.kind) ? body.kind : undefined;
      if (!p || !/^[A-Za-z0-9_-]{1,12}$/.test(id)) return [400, { ok: false, error: 'send {"id", "x", "y", "theta"?, "kind"?}' }];
      world.map.stations = [...world.map.stations.filter((s) => s.id !== id), { id, name: String(body.name ?? id), theta: 0, ...p, ...(kind && kind !== 'station' ? { kind } : {}) }];
      return [200, { ok: true }];
    }
    case 'POST /sim/obstacles': {
      if (body?.remove !== undefined) {
        world.obstacles = world.obstacles.filter((o) => o.id !== body.remove);
        return [200, { ok: true }];
      }
      const p = poseFrom(body);
      if (!p || !['person', 'pallet'].includes(body?.kind)) return [400, { ok: false, error: 'send {"kind": "person"|"pallet", "x", "y"}' }];
      const o = body.kind === 'person' ? { id: randomUUID().slice(0, 8), kind: 'person', x: p.x, y: p.y, r: 0.25 } : { id: randomUUID().slice(0, 8), kind: 'pallet', x: p.x, y: p.y, w: 1.2, h: 0.8, theta: p.theta ?? 0 };
      world.obstacles.push(o);
      world.log('obstacle', `${o.kind} placed at (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);
      return [200, { ok: true, obstacle: o }];
    }
    case 'POST /sim/estop':
      // The red button on the robot itself: it works without Wi-Fi, unlike POST /api/v0/estop.
      return [200, body?.engaged === false ? world.reset() : world.estopSet(true)];
    case 'POST /sim/obstacles/clear':
      world.obstacles = [];
      return [200, { ok: true }];
    case 'POST /sim/faults':
      for (const [k, v] of Object.entries(body ?? {})) {
        const r = world.setFault(k, !!v);
        if (!r.ok) return [400, r];
      }
      return [200, { ok: true, faults: world.faults }];
    case 'POST /sim/speed': {
      const s = num(body?.speed);
      if (![1, 2, 5, 10].includes(s)) return [400, { ok: false, error: 'speed is 1, 2, 5 or 10' }];
      sim.speed = s;
      return [200, { ok: true }];
    }
    case 'POST /sim/teleport': {
      const p = poseFrom(body);
      if (!p || world.collides({ theta: world.robot.theta, ...p })) return [400, { ok: false, error: 'that pose is not free' }];
      world.cancel('teleported');
      Object.assign(world.robot, { theta: world.robot.theta, ...p, v: 0, w: 0, charging: false });
      return [200, { ok: true }];
    }
    case 'POST /sim/battery': {
      const b = num(body?.battery);
      if (Number.isNaN(b)) return [400, { ok: false, error: 'send {"battery": 0–100}' }];
      world.robot.battery = clamp(b, 0, 100);
      return [200, { ok: true }];
    }
    case 'POST /sim/reset':
      sim.speed = 1;
      world.loadMap(world.map);
      world.log('sim', 'Simulation reset');
      return [200, { ok: true }];
    default:
      return null;
  }
}

/** One bridge: a world, its clock, the HTTP server and the WebSocket clients. */
export function createBridge({ tickMs = 50, log = () => {} } = {}) {
  const instanceId = randomUUID();
  const world = new World({ seed: Date.now() & 0xffff });
  const sim = { speed: 1, instanceId };
  const apiClients = new Set();
  const simClients = new Map(); // socket → last event seq sent
  let scanAge = 0;

  const clock = setInterval(() => {
    // Substeps keep the physics at 50 ms however fast the clock runs.
    for (let k = 0; k < sim.speed; k++) {
      world.step(tickMs / 1000);
      scanAge += tickMs;
      if (scanAge >= 100) {
        scanAge = 0;
        world.scan = world.lidar();
        if (world.mapping) world.integrateScan();
      }
    }
    if (++broadcastTick % 2) return; // 10 Hz to clients
    const status = JSON.stringify({ type: 'status', ...world.status() });
    const scan = JSON.stringify({ type: 'scan', ...world.scan });
    if (world.faults.wifi) {
      for (const s of apiClients) s.destroy(); // the robot is out of reach
      apiClients.clear();
    }
    for (const s of apiClients) {
      wsSend(s, status);
      wsSend(s, scan);
    }
    for (const [s, seen] of simClients) {
      const snap = world.world(seen);
      if (snap.events.length) simClients.set(s, snap.events[snap.events.length - 1].seq);
      wsSend(s, JSON.stringify({ type: 'world', instanceId, speed: sim.speed, ...snap }));
    }
  }, tickMs);
  let broadcastTick = 0;

  function cors(req) {
    const origin = req.headers.origin;
    if (!origin || !originAllowed(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    };
  }
  function reply(req, res, status, value, type = 'application/json') {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...cors(req) });
    res.end(value === undefined ? '' : type === 'application/json' ? JSON.stringify(value) : value);
  }

  const server = http.createServer((req, res) => {
    if (!originAllowed(req.headers.origin))
      return reply(req, res, 403, { error: `origin ${req.headers.origin} is not allowed — start the bridge with --allow-origin ${req.headers.origin}` });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') return reply(req, res, 204);
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 8_000_000) req.destroy();
    });
    req.on('end', () => {
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return reply(req, res, 400, { ok: false, error: 'the body is not JSON' });
        }
      }
      const route = url.pathname.replace(/\/+$/, '') || '/';
      if (route === '/health' || route === '/') {
        return reply(req, res, 200, {
          ok: true,
          instanceId,
          provisional: true,
          note: 'PROVISIONAL interface — not the AMR600 specification',
          speed: sim.speed,
          api: '/api/v0',
          clients: { api: apiClients.size, workspace: simClients.size },
        });
      }
      if (route.startsWith('/api/')) {
        if (world.faults.wifi) return reply(req, res, 503, { ok: false, error: 'robot unreachable — Wi-Fi lost' });
        if (route === '/api/v0/missions/log.csv' && req.method === 'GET') return reply(req, res, 200, runsCsv(world.runs), 'text/csv');
        const out = provisionalApi(world, req.method, route, body);
        if (out) {
          if (req.method === 'POST') log(`${route} → ${out[0]}${out[1].error ? ` ${out[1].error}` : ''}`);
          return reply(req, res, out[0], out[1]);
        }
      }
      if (route.startsWith('/sim/')) {
        const out = simApi(world, sim, req.method, route, req.method === 'GET' ? Object.fromEntries(url.searchParams) : body);
        if (out) return reply(req, res, out[0], out[1]);
      }
      reply(req, res, 404, { ok: false, error: 'not found' });
    });
  });

  server.on('upgrade', (req, socket) => {
    if (!originAllowed(req.headers.origin)) return socket.destroy();
    const route = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (route === '/api/v0/ws') {
      if (world.faults.wifi) return socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      wsAccept(req, socket);
      apiClients.add(socket);
      log(`program connected to /api/v0/ws (${apiClients.size})`);
      wsRead(socket, (text) => {
        // The same commands as over HTTP: {"op": "POST /api/v0/teleop", "body": {...}}.
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return wsSend(socket, JSON.stringify({ type: 'error', error: 'not JSON' }));
        }
        const [method, route2] = String(msg.op ?? '').split(' ');
        const out = world.faults.wifi ? [503, { ok: false, error: 'robot unreachable — Wi-Fi lost' }] : provisionalApi(world, method, route2 ?? '', msg.body ?? {});
        wsSend(socket, JSON.stringify({ type: 'reply', id: msg.id ?? null, status: out?.[0] ?? 404, ...(out?.[1] ?? { ok: false, error: 'unknown op' }) }));
      });
      socket.on('close', () => apiClients.delete(socket));
      socket.on('error', () => apiClients.delete(socket));
    } else if (route === '/sim/ws') {
      wsAccept(req, socket);
      simClients.set(socket, Math.max(0, world.eventSeq - 100));
      wsRead(socket, () => {});
      socket.on('close', () => simClients.delete(socket));
      socket.on('error', () => simClients.delete(socket));
    } else socket.destroy();
  });

  server.on('close', () => {
    clearInterval(clock);
    for (const s of [...apiClients, ...simClients.keys()]) s.destroy();
  });
  return { server, world, sim };
}

async function start() {
  const port = Number(arg('http-port') ?? process.env.AMR_HTTP_PORT ?? 8204);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`--http-port must be a port number (got ${arg('http-port') ?? process.env.AMR_HTTP_PORT})`);
    process.exit(2);
  }
  const stamp = () => new Date().toISOString().slice(11, 19);
  const { server } = createBridge({ log: (m) => console.log(`${stamp()}  ${m}`) });
  await new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new Error(error.code === 'EADDRINUSE' ? `Port ${port} is in use — the AMR bridge is probably already running.` : error.message)));
    server.listen(port, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`AMR bridge ready on ${base} — open the AMR workspace`);
  console.log(`  PROVISIONAL robot API: ${base}/api/v0  (status, map, scan, goal, teleop, missions …)  and ws://127.0.0.1:${server.address().port}/api/v0/ws`);
  console.log('  This is a stand-in until the AMR600 interface is specified.');
  const stop = () => (server.close(), process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// =====================================================================================
// Self-check
// =====================================================================================

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

/** Runs the world for `seconds` of simulated time, with scans at 10 Hz as the bridge does. */
function run(world, seconds, until) {
  for (let k = 0; k < Math.round(seconds / 0.05); k++) {
    world.step(0.05);
    if (k % 2 === 0) {
      world.scan = world.lidar();
      if (world.mapping) world.integrateScan();
    }
    if (until?.()) return true;
  }
  return false;
}

async function check() {
  // A*: found, and not found.
  const w0 = new World();
  const g = w0.inflatedFor(false);
  const p = astar(g, { x: 2.5, y: 3.0 }, { x: 15, y: 10.3 });
  assert(p && p.length >= 2, 'A* finds a path across the dojo');
  for (let i = 1; i < p.length; i++) assert(lineFree(g, p[i - 1], p[i]), 'every path segment is free of the inflated map');
  assert(astar(g, { x: 2.5, y: 3.0 }, { x: 4, y: 9.05 }) === null, 'no path into a rack');
  const boxed = rasterise({ width: 6, height: 6, resolution: 0.05, walls: [[0, 0, 6, 0.1], [0, 5.9, 6, 0.1], [0, 0, 0.1, 6], [5.9, 0, 0.1, 6], [3, 0, 0.1, 6]] });
  assert(astar(inflate(boxed, 0.4), { x: 1.5, y: 3 }, { x: 4.5, y: 3 }) === null, 'no path through a closed wall');
  assert(astar(inflate(boxed, 0.4), { x: 1.5, y: 3 }, { x: 1.5, y: 1.0 }) !== null, 'a path inside the same room');

  // Navigation reaches a goal.
  const w1 = new World();
  assert(w1.goTo({ x: 12, y: 4.6, theta: 0 }).ok, 'a goal is accepted');
  assert(run(w1, 60, () => !w1.task), 'the robot arrives within a minute');
  const e1 = w1.estimate();
  assert(hypot(w1.robot.x - 12, w1.robot.y - 4.6) < 0.25 && Math.abs(wrap(e1.theta)) < 5 * DEG, `it stops at the goal (${w1.robot.x.toFixed(2)}, ${w1.robot.y.toFixed(2)})`);

  // Safety: a person in the stop zone stops it short; once clear it goes on.
  const w2 = new World();
  Object.assign(w2.robot, { x: 3, y: 3, theta: 0 });
  w2.goTo({ x: 13, y: 3, theta: 0 });
  run(w2, 3);
  const vBefore = w2.robot.v;
  w2.obstacles.push({ id: 'p', kind: 'person', x: w2.robot.x + 2.2, y: 3, r: 0.25 });
  const stopped = run(w2, 10, () => w2.safety.level === 'stop' && Math.abs(w2.robot.v) < 1e-3);
  const gap = 0 + w2.robot.x + ROBOT.length / 2;
  assert(vBefore > 0.5 && stopped, `the robot stops for a person in the stop zone (was ${vBefore.toFixed(2)} m/s)`);
  assert(!w2.robot.bumped && w2.obstacles[0].x - 0.25 - gap > 0.05, `and stops short of them (${(w2.obstacles[0].x - 0.25 - gap).toFixed(2)} m left)`);
  assert(w2.status().state === 'blocked' && w2.task, 'it waits, the task kept');
  w2.obstacles = [];
  assert(run(w2, 60, () => !w2.task) && hypot(w2.robot.x - 13, w2.robot.y - 3) < 0.25, 'and continues when the path is clear');
  // The wait has a limit.
  const w2b = new World();
  Object.assign(w2b.robot, { x: 3, y: 3, theta: 0 });
  w2b.obstacles.push({ id: 'p', kind: 'person', x: 5.2, y: 3, r: 0.25 });
  w2b.goTo({ x: 13, y: 3, theta: 0 });
  run(w2b, ROBOT.safety.waitTimeout + 5);
  assert(!w2b.task && w2b.events.some((e) => e.message.includes('path blocked')), 'a path blocked longer than the timeout fails the task');

  // Battery falls with distance and with time.
  const w3 = new World();
  Object.assign(w3.robot, { x: 3, y: 3, theta: 0, battery: 80 });
  w3.goTo({ x: 13, y: 3, theta: 0 });
  run(w3, 40, () => !w3.task);
  const expected = 80 - w3.distance * ROBOT.battery.perMeter - (ROBOT.battery.perHour / 3600) * w3.t;
  assert(w3.distance > 9.5 && Math.abs(w3.robot.battery - expected) < 0.01, `battery drops by distance and time (${w3.robot.battery.toFixed(3)} vs ${expected.toFixed(3)})`);
  const idle = new World();
  idle.robot.battery = 50;
  for (let k = 0; k < 72000; k++) idle.step(0.05);
  assert(Math.abs(idle.robot.battery - (50 - ROBOT.battery.perHour)) < 0.01, 'an idle hour costs perHour');

  // Trolley: longer stopping distance, slower, hook and unhook.
  assert(stoppingDistance(0.6, true) > stoppingDistance(0.6, false) * 1.5, 'braking distance is longer with a trolley');
  assert(safetyZones(0.6, true).stop > safetyZones(0.6, false).stop, 'so the stop zone grows with it');
  const brake = (hooked) => {
    const w = new World();
    Object.assign(w.robot, { x: 3, y: 3, theta: 0 });
    if (hooked) {
      w.robot.trolleyTheta = w.robot.theta;
      w.trolleys = [{ id: 'X', ...w.trolleyPose(), hooked: true }];
      w.robot.trolley = 'X';
    }
    w.robot.v = 0.6;
    const x0 = w.robot.x;
    run(w, 5, () => w.robot.v < 1e-4);
    return w.robot.x - x0;
  };
  const dFree = brake(false);
  const dTrolley = brake(true);
  assert(dTrolley > dFree * 1.4, `a trolley stops later (${dFree.toFixed(2)} m → ${dTrolley.toFixed(2)} m)`);
  const w4 = new World();
  const t1 = w4.station('T1');
  Object.assign(w4.robot, { x: t1.x, y: t1.y, theta: t1.theta });
  assert(w4.hook().ok && w4.robot.trolley === 'TR1', 'the robot hooks the trolley parked behind it');
  assert(w4.footprints().length === 2, 'the footprint grows by the trolley');
  w4.setTeleop(0.5, 1.0);
  run(w4, 0.4);
  assert(Math.abs(w4.robot.w) <= Math.abs(w4.robot.v) / ROBOT.trolley.minRadius + 1e-9, 'with a trolley it cannot turn tighter than its minimum radius');
  w4.teleop = null;
  run(w4, 3);
  assert(w4.unhook().ok && !w4.robot.trolley && w4.trolleys[0].hooked === false, 'and unhooks it');

  // A three-station mission with accept buttons, logged.
  const w5 = new World();
  assert(w5.startMission('M1').ok, 'mission M1 is queued');
  const waitAt = (st) => run(w5, 120, () => w5.run?.state === 'waiting' && w5.run.steps[w5.run.step].station === st);
  assert(waitAt('S1'), 'the robot waits at S1');
  assert(!w5.accept('S2').ok, 'accept at the wrong station is refused');
  assert(w5.accept('S1').ok && waitAt('S2') && w5.accept().ok && waitAt('S3') && w5.accept('S3').ok, 'accept moves it on through S2 and S3');
  run(w5, 1);
  assert(!w5.run && w5.runs.length === 1 && w5.runs[0].result === 'done' && w5.runs[0].cycleS > 10, 'the run ends done with a cycle time');
  const csv = runsCsv(w5.runs).trim().split('\r\n');
  assert(csv.length === 2 && csv[0].startsWith('run,mission,name') && csv[1].includes(',done,'), 'the mission log exports as CSV');

  // The trolley mission: hook at T1, accept at S2, unhook at T2.
  // Several seeds: the localization noise changes the approach, and the mission must not depend on luck.
  for (const seed of [1, 2, 3, 4, 5]) {
    const w5b = new World({ seed });
    w5b.startMission('M2', { autoAcceptS: 1 });
    run(w5b, 300, () => w5b.runs.length > 0);
    assert(w5b.runs[0]?.result === 'done', `the trolley mission completes, seed ${seed} (${JSON.stringify(w5b.runs[0])}, ${w5b.events.slice(-4).map((e) => e.message).join(' | ')})`);
    assert(w5b.runs[0].stops === 0, `turning on the spot beside the trolley is not a safety stop (seed ${seed}: ${w5b.runs[0].stops})`);
    assert(!w5b.robot.trolley && hypot(w5b.trolleys[0].x - w5b.station('T2').x, w5b.trolleys[0].y - w5b.station('T2').y) < 2, 'the trolley is left at T2');
    if (seed === 1) {
      // The parked trolley is planned around: going to charge from T2 does not drive into it.
      w5b.startMission('M3');
      run(w5b, 200, () => w5b.runs.length > 1);
      assert(w5b.runs[1]?.result === 'done' && w5b.robot.charging, `from T2 the robot docks past the trolley it left (${JSON.stringify(w5b.runs[1])})`);
    }
  }

  // Faults: localization lost stops the robot until relocalized; docking can fail.
  const w6 = new World();
  w6.goTo({ x: 12, y: 4.6 });
  run(w6, 3);
  w6.setFault('localization', true);
  run(w6, 3);
  assert(Math.abs(w6.robot.v) < 1e-3 && w6.status().state === 'localization_lost' && w6.status().pose === null, 'localization lost: stopped, no pose');
  w6.setFault('localization', false);
  assert(!w6.relocalize({ x: w6.robot.x + 2, y: w6.robot.y, theta: w6.robot.theta }).ok, 'a pose far from the truth does not relocalize');
  assert(w6.relocalize({ x: w6.robot.x + 0.2, y: w6.robot.y, theta: w6.robot.theta }).ok && w6.estimate(), 'a close pose does');
  const w7 = new World();
  w7.setFault('docking', true);
  assert(w7.dock().ok, 'docking starts');
  run(w7, 60, () => w7.events.some((e) => e.message.startsWith('Docking failed')));
  assert(!w7.robot.charging && w7.events.some((e) => e.message.startsWith('Docking failed')), 'docking fails under the fault');
  w7.setFault('docking', false);
  run(w7, 5);
  assert(w7.dock().ok && run(w7, 60, () => w7.robot.charging), 'and succeeds without it');
  const b0 = w7.robot.battery;
  run(w7, 60);
  assert(w7.robot.battery > b0, 'docked, the battery charges');

  // Mapping: a scan marks free and occupied cells; the saved map plans.
  const w8 = new World();
  w8.startMapping();
  run(w8, 1);
  const counts = [0, 0, 0];
  for (const c of w8.built) counts[c]++;
  assert(counts[1] > 1000 && counts[2] > 50, `scans build an occupancy grid (${counts[1]} free, ${counts[2]} occupied)`);
  w8.stopMapping(true);
  assert(w8.savedMap && w8.goTo({ x: 4, y: 3 }).ok, 'the saved map is used to plan where it was scanned');
  assert(!w8.goTo({ x: 15, y: 10.3 }).ok, 'and never into space it did not see');

  // The provisional API and the Wi-Fi fault over real HTTP.
  const { server, world } = createBridge({ tickMs: 20 });
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const call = async (method, p2, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${p2}`, { method, body: body ? JSON.stringify(body) : undefined });
      return [res.status, res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text()];
    };
    const [s1, st] = await call('GET', '/api/v0/status');
    assert(s1 === 200 && st.provisional && st.pose && st.state === 'idle', 'GET /api/v0/status');
    const [s2] = await call('POST', '/api/v0/goal', { station: 'S1' });
    assert(s2 === 200 && world.task, 'POST /api/v0/goal {station}');
    assert((await call('POST', '/api/v0/goal', { x: 'a' }))[0] === 400, 'a bad goal is 400');
    assert((await call('POST', '/sim/faults', { wifi: true }))[0] === 200, 'inject Wi-Fi loss');
    assert((await call('GET', '/api/v0/status'))[0] === 503, 'Wi-Fi lost: the robot API is unreachable');
    await new Promise((r) => setTimeout(r, 800));
    assert(Math.abs(world.robot.v) < 0.05, 'and the robot has stopped');
    await call('POST', '/sim/faults', { wifi: false });
    const [s3, csvText] = await call('GET', '/api/v0/missions/log.csv');
    assert(s3 === 200 && csvText.startsWith('run,mission'), 'the mission log is served as CSV');
    // WebSocket: handshake and one status frame.
    const net = await import('node:net');
    const frame = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () =>
        sock.write(`GET /api/v0/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`),
      );
      let buf = Buffer.alloc(0);
      sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        const rest = buf.subarray(end + 4);
        if (rest.length < 4) return;
        let len = rest[1] & 127;
        let off = 2;
        if (len === 126) {
          len = rest.readUInt16BE(2);
          off = 4;
        }
        if (rest.length < off + len) return;
        sock.destroy();
        resolve({ head, msg: JSON.parse(rest.subarray(off, off + len).toString()) });
      });
      setTimeout(() => reject(new Error('no WebSocket frame')), 2000).unref();
    });
    assert(frame.head.includes('101') && frame.head.includes('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=') && frame.msg.type === 'status', 'the WebSocket pushes status');
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
  console.log('amr bridge check passed');
}

if (process.argv.includes('--check')) {
  check()
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(() => setTimeout(() => process.exit(), 200).unref());
} else if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  start().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
