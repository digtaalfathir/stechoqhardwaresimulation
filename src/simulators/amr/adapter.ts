/**
 * PROVISIONAL — the one module that talks to the AMR.
 *
 * The AMR600 interface specification does not exist yet, so the robot side
 * (`RobotApi`) speaks the bridge's stand-in API, /api/v0 (HTTP + JSON). When the
 * real interface is known — the AMR600's own, or rosbridge — a new `RobotApi`
 * replaces `provisionalApi` here and nothing else in the workspace changes.
 *
 * `SimControl` is not a robot interface at all: it is the simulator's own
 * controls (the world as it truly is, obstacles, faults, maps, speed), which a
 * real robot would not have.
 */

export interface Pose {
  x: number;
  y: number;
  theta?: number;
}

export interface Result {
  ok: boolean;
  error?: string;
  [k: string]: unknown;
}

export interface MissionStep {
  station: string;
  action: 'accept' | 'pass' | 'hook' | 'unhook' | 'dock';
}

export interface Mission {
  id: string;
  name: string;
  steps: MissionStep[];
}

/** What the workspace may ask of the robot. Swap the implementation, keep the shape. */
export interface RobotApi {
  readonly name: string;
  goal(base: string, goal: Pose | { station: string }): Promise<Result>;
  cancel(base: string): Promise<Result>;
  teleop(base: string, v: number, w: number): Promise<Result>;
  estop(base: string): Promise<Result>;
  reset(base: string): Promise<Result>;
  relocalize(base: string, pose: Pose): Promise<Result>;
  dock(base: string): Promise<Result>;
  undock(base: string): Promise<Result>;
  hook(base: string): Promise<Result>;
  unhook(base: string): Promise<Result>;
  mapping(base: string, on: boolean, save?: boolean): Promise<Result>;
  missions(base: string): Promise<Result & { missions?: Mission[] }>;
  startMission(base: string, id: string, opts: { repeat: number; intervalS: number; autoAcceptS: number }): Promise<Result>;
  accept(base: string, station?: string): Promise<Result>;
  cancelMissions(base: string): Promise<Result>;
  runsCsv(base: string): Promise<string>;
}

async function call(url: string, method: 'GET' | 'POST', body?: unknown): Promise<Result> {
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => ({}))) as Result;
    if (!res.ok) return { ...json, ok: false, error: json.error ?? `${res.status} ${res.statusText}` };
    return { ...json, ok: json.ok ?? true };
  } catch (error) {
    return { ok: false, error: `bridge unreachable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const post = (base: string, path: string, body: unknown = {}) => call(`${base}/api/v0${path}`, 'POST', body);

/** The bridge's stand-in API, /api/v0. PROVISIONAL. */
export const provisionalApi: RobotApi = {
  name: 'PROVISIONAL /api/v0',
  goal: (b, goal) => post(b, '/goal', goal),
  cancel: (b) => post(b, '/cancel'),
  teleop: (b, v, w) => post(b, '/teleop', { v, w }),
  estop: (b) => post(b, '/estop'),
  reset: (b) => post(b, '/reset'),
  relocalize: (b, pose) => post(b, '/localization/initialpose', pose),
  dock: (b) => post(b, '/dock'),
  undock: (b) => post(b, '/undock'),
  hook: (b) => post(b, '/trolley/hook'),
  unhook: (b) => post(b, '/trolley/unhook'),
  mapping: (b, on, save = true) => post(b, on ? '/mapping/start' : '/mapping/stop', on ? {} : { save }),
  missions: (b) => call(`${b}/api/v0/missions`, 'GET'),
  startMission: (b, id, o) => post(b, '/missions/start', { mission: id, repeat: o.repeat, interval_s: o.intervalS, auto_accept_s: o.autoAcceptS }),
  accept: (b, station) => post(b, '/missions/accept', station ? { station } : {}),
  cancelMissions: (b) => post(b, '/missions/cancel'),
  runsCsv: async (b) => {
    const res = await fetch(`${b}/api/v0/missions/log.csv`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.text();
  },
};

/** The simulator's own controls — never part of a robot's interface. */
export const simControl = {
  world: (b: string, since: number) => call(`${b}/sim/world?since=${since}`, 'GET'),
  map: (b: string) => call(`${b}/sim/map`, 'GET'),
  built: (b: string) => call(`${b}/sim/built`, 'GET'),
  loadMap: (b: string, map: unknown) => call(`${b}/sim/map`, 'POST', map),
  defaultMap: (b: string) => call(`${b}/sim/map/default`, 'POST', {}),
  discardSaved: (b: string) => call(`${b}/sim/map/discard-saved`, 'POST', {}),
  addStation: (b: string, s: { id: string; x: number; y: number; theta?: number; kind?: string }) => call(`${b}/sim/stations`, 'POST', s),
  addObstacle: (b: string, kind: 'person' | 'pallet', p: Pose) => call(`${b}/sim/obstacles`, 'POST', { kind, ...p }),
  removeObstacle: (b: string, id: string) => call(`${b}/sim/obstacles`, 'POST', { remove: id }),
  /** The red button on the robot: works without Wi-Fi. `false` is the reset key next to it. */
  estopButton: (b: string, engaged: boolean) => call(`${b}/sim/estop`, 'POST', { engaged }),
  clearObstacles: (b: string) => call(`${b}/sim/obstacles/clear`, 'POST', {}),
  faults: (b: string, f: Record<string, boolean>) => call(`${b}/sim/faults`, 'POST', f),
  speed: (b: string, speed: number) => call(`${b}/sim/speed`, 'POST', { speed }),
  teleport: (b: string, p: Pose) => call(`${b}/sim/teleport`, 'POST', p),
  battery: (b: string, battery: number) => call(`${b}/sim/battery`, 'POST', { battery }),
  reset: (b: string) => call(`${b}/sim/reset`, 'POST', {}),
};
