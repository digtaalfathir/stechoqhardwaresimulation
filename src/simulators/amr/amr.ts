import { Simulator } from '../core/simulator';
import type { ActionDef, ConfigField, SimulatorMeta, StateRow } from '../core/types';
import { provisionalApi, simControl, type Mission, type Pose, type Result } from './adapter';

/**
 * AMR600 — an autonomous mobile robot on a factory floor.
 *
 * The robot itself (kinematics, LiDAR, safety fields, planner, missions, battery)
 * runs in the AMR bridge, public/amr-bridge.mjs, so a participant's program can
 * drive it over the network exactly as it would a real robot. This class only
 * polls the bridge for the world and sends commands through the adapter.
 *
 * PROVISIONAL: the AMR600 interface is not specified yet. Every robot command
 * goes through `adapter.ts`, the one file to change when it is.
 */

export interface Station {
  id: string;
  name?: string;
  x: number;
  y: number;
  theta: number;
  kind?: 'dock' | 'trolley';
}

/** [x, y, w, h] in metres, x/y = lower-left corner. */
export type Rect = [number, number, number, number];

export interface Mark {
  kind: 'lane' | 'zone';
  points?: [number, number][];
  rect?: Rect;
  label?: string;
}

export interface MapInfo {
  name: string;
  width: number;
  height: number;
  resolution: number;
  cols: number;
  rows: number;
  /** 1 = occupied, row-major from (0,0) upward. */
  cells: Uint8Array;
  walls: Rect[];
  racks: Rect[];
  marks: Mark[];
  version: number;
  robot: RobotParams;
}

export interface RobotParams {
  length: number;
  width: number;
  maxSpeed: number;
  lidar: { range: number; fovDeg: number; x: number };
  trolley: { length: number; width: number; gap: number };
  [k: string]: unknown;
}

export interface Built {
  version: number;
  cols: number;
  rows: number;
  /** 0 unknown, 1 free, 2 occupied. */
  built: Uint8Array | null;
  saved: Uint8Array | null;
}

export interface BridgeEvent {
  seq: number;
  t: number;
  at: string;
  kind: string;
  message: string;
  level?: 'error' | 'warn';
}

export interface Run {
  id: number;
  mission: string;
  name: string;
  of: string;
  startedAt: string;
  endedAt: string;
  cycleS: number;
  result: string;
  reason: string;
  stops: number;
  waitS: number;
  distanceM: number;
  stepsDone: number;
  steps: number;
}

export interface Obstacle {
  id: string;
  kind: 'person' | 'pallet';
  x: number;
  y: number;
  r?: number;
  w?: number;
  h?: number;
  theta?: number;
}

export interface Trolley {
  id: string;
  x: number;
  y: number;
  theta: number;
  w: number;
  h: number;
  hooked: boolean;
}

/** One /sim/world answer. */
export interface World {
  instanceId: string;
  speed: number;
  t: number;
  state: string;
  pose: { x: number; y: number; theta: number } | null;
  truth: { x: number; y: number; theta: number };
  velocity: { v: number; w: number };
  battery: number;
  charging: boolean;
  estop: boolean;
  bumped: boolean;
  trolley: string | null;
  safety: { level: 'clear' | 'warn' | 'stop'; stop_zone_m: number; warn_zone_m: number };
  goal: Pose | null;
  mapping: boolean;
  mission: { run: number; mission: string; name: string; of: string; step: number; steps: { station: string; action: string }[]; state: string } | null;
  queued: number;
  faults: { wifi: boolean; localization: boolean; docking: boolean };
  /** Ranges from the LiDAR, angles relative to the robot's heading. */
  scan: { angleMin: number; angleStep: number; range: number; ranges: number[] };
  path: [number, number][] | null;
  obstacles: Obstacle[];
  stations: Station[];
  trolleys: Trolley[];
  mapVersion: number;
  builtVersion: number;
  savedMap: boolean;
  distance: number;
  runs: Run[];
  queue: { id: number; name: string; of: string; in_s: number }[];
  events: BridgeEvent[];
}

export interface AmrState {
  bridge: 'unknown' | 'up' | 'down';
  world: World | null;
  map: MapInfo | null;
  built: Built | null;
  missions: Mission[];
  log: BridgeEvent[];
  /** Last command the robot refused, so the panel can say why. */
  lastError: string | null;
}

const MAX_LOG = 300;

const b64 = (s: string | null | undefined) => (s ? Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) : null);

export class AmrSimulator extends Simulator<AmrState> {
  readonly meta: SimulatorMeta = {
    id: 'amr',
    name: 'AMR600',
    category: 'Factory Devices',
    icon: 'robot',
    tagline: 'An autonomous mobile robot on a factory map: LiDAR, safety fields, missions, trolley and docking — over a provisional API.',
    description:
      'A differential-drive AMR on a 2D factory floor, simulated by a local bridge. It maps by teleop, localizes, plans with A* and follows its path; a 270° LiDAR feeds safety fields that grow with speed, so a person in the way slows it, stops it and lets it resume. Missions visit stations with accept buttons, repeat on a schedule and land in a log you can export as CSV; it hooks a trolley, docks to charge and drains its battery as it drives. Wi-Fi, localization and docking faults can be injected. The AMR600 interface is not specified yet, so programs talk to a PROVISIONAL HTTP / WebSocket API behind one adapter.',
    protocols: ['HTTP (provisional)', 'WebSocket (provisional)'],
  };

  readonly configFields: ConfigField[] = [
    {
      key: 'bridgeUrl',
      label: 'Bridge URL',
      type: 'text',
      default: 'http://127.0.0.1:8204',
      mono: true,
      hint: 'Start it with node amr-bridge.mjs (or npm run amr-bridge in the repo)',
    },
  ];

  readonly actions: ActionDef[] = [
    { id: 'clear-log', label: 'Clear log', tone: 'danger', hint: 'Empty the event log on this page' },
    { id: 'reset', label: 'Reset simulation', tone: 'danger', hint: 'Put the robot back at the start of the map, battery 85 %, no missions' },
  ];

  readonly api = provisionalApi;

  /** Overridable so a check never touches the network. */
  fetchWorld: (url: string, since: number) => Promise<Result> = (url, since) => simControl.world(url, since);

  private poller: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private since = 0;
  private instanceId = '';
  private builtAt = 0;

  protected initialState(): AmrState {
    return { bridge: 'unknown', world: null, map: null, built: null, missions: [], log: [], lastError: null };
  }

  bridgeUrl() {
    return (this.cfg('bridgeUrl') || 'http://127.0.0.1:8204').replace(/\/+$/, '');
  }

  protected onConfigApplied() {
    this.since = 0;
    this.instanceId = '';
    this.setState({ map: null, built: null });
    if (!this.poller) this.poller = this.every(100, () => void this.poll());
  }

  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const answer = await this.fetchWorld(this.bridgeUrl(), this.since);
      if (!answer.ok || !answer.instanceId) {
        if (this.state.bridge !== 'down') this.setState({ bridge: 'down' });
        return;
      }
      await this.ingest(answer as unknown as World);
    } finally {
      this.polling = false;
    }
  }

  /** Applies one /sim/world answer; fetches the map and missions when they change. */
  async ingest(w: World) {
    const base = this.bridgeUrl();
    if (w.instanceId !== this.instanceId) {
      this.instanceId = w.instanceId;
      this.since = 0;
      this.setState({ map: null, built: null, log: [] });
      void this.refreshMissions();
    }
    let { map, built, log } = this.state;
    if (!map || map.version !== w.mapVersion) {
      const m = await simControl.map(base);
      if (m.ok) map = { ...(m as unknown as MapInfo), cells: b64(m.occupancy as string) ?? new Uint8Array() };
      built = null;
    }
    const wantBuilt = w.builtVersion > 0 && (!built || built.version !== w.builtVersion) && Date.now() - this.builtAt > 900;
    if (wantBuilt || (w.builtVersion === 0 && built)) {
      this.builtAt = Date.now();
      const b = w.builtVersion ? await simControl.built(base) : null;
      built = b?.ok ? { ...(b as unknown as Built), built: b64(b.built as string), saved: b64(b.saved as string) } : null;
    }
    if (w.events.length) {
      this.since = w.events[w.events.length - 1].seq;
      log = [...w.events.slice().reverse(), ...log].slice(0, MAX_LOG);
      for (const e of w.events) {
        if (e.kind === 'mission' || e.kind === 'safety' || e.level === 'error')
          this.emit(`AMR_${e.kind.toUpperCase()}`, { ...e }, { tone: e.level === 'error' ? 'error' : e.kind === 'safety' ? 'warn' : 'ok', summary: e.message });
      }
    }
    this.setState({ bridge: 'up', world: w, map, built, log });
  }

  async refreshMissions() {
    const r = await this.api.missions(this.bridgeUrl());
    if (r.ok && r.missions) this.setState({ missions: r.missions });
  }

  /** Runs a robot command and keeps its refusal visible. */
  async command(fn: (base: string) => Promise<Result>): Promise<Result> {
    const r = await fn(this.bridgeUrl());
    this.setState({ lastError: r.ok ? null : (r.error ?? 'refused') });
    return r;
  }

  halt() {
    this.stop(this.poller);
    this.poller = null;
  }

  protected onAction(id: string) {
    if (id === 'clear-log') this.setState({ log: [] });
  }

  reset() {
    void simControl.reset(this.bridgeUrl());
    super.reset();
    this.poller = null;
    this.onConfigApplied();
  }

  stateRows(): StateRow[] {
    const w = this.state.world;
    if (this.state.bridge !== 'up' || !w) return [{ label: 'Bridge', value: this.state.bridge, tone: 'warn' }];
    return [
      { label: 'Bridge', value: `up · ×${w.speed}`, tone: w.speed > 1 ? 'warn' : 'ok' },
      { label: 'State', value: w.state, tone: w.state === 'estop' || w.state === 'localization_lost' || w.state === 'blocked' ? 'error' : 'ok', mono: true },
      { label: 'Battery', value: `${w.battery.toFixed(1)} %${w.charging ? ' ⚡' : ''}`, tone: w.battery < 20 ? 'warn' : 'ok', mono: true },
      { label: 'Safety field', value: w.safety.level, tone: w.safety.level === 'stop' ? 'error' : w.safety.level === 'warn' ? 'warn' : 'ok', mono: true },
      { label: 'Mission', value: w.mission ? `${w.mission.name} ${w.mission.of}` : '—', mono: true },
      { label: 'Runs logged', value: String(w.runs.length), mono: true },
    ];
  }

  samplePayload(): Record<string, unknown> {
    return {
      provisional: true,
      state: 'navigating',
      pose: { x: 6.214, y: 4.6, theta: 0.0012 },
      velocity: { v: 0.82, w: 0.01 },
      battery: 83.4,
      charging: false,
      estop: false,
      trolley: null,
      safety: { level: 'clear', stop_zone_m: 0.82, warn_zone_m: 1.26 },
      mission: { run: 1, mission: 'M1', name: 'Line feed: 3 stations', of: '1/1', step: 1, state: 'driving' },
    };
  }
}
