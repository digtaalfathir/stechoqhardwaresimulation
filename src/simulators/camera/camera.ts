import { Simulator } from '../core/simulator';
import type { ActionDef, ConfigField, SimulatorMeta, StateRow } from '../core/types';
import { DEMO_SIDECAR, keyAt, parseSidecar, tally, type DetectionResult, type ScoredResult, type Sidecar } from './vision';

/**
 * Camera (Webcam) — the picture source for an AI Vision class.
 *
 * The participant's YOLO program reads a camera through OpenCV. On the practice
 * bench that is the USB webcam (`0`); here it is the MJPEG stream of the camera
 * bridge, fed by the workspace playing a scenario video. The program is the
 * same, only its source differs. It POSTs its verdicts back to the bridge, and
 * this device scores each one against the video's answer key.
 *
 * The frame pump needs a canvas and a <video>, so it lives with the workspace
 * (components/camera/pump.ts); this class keeps the settings it reads, the
 * bridge link and the results.
 */

export type BridgeMode = 'stream' | 'results-only';
export type Resolution = '1280x720' | '640x480';
export const RESOLUTIONS: Resolution[] = ['1280x720', '640x480'];
export const FPS_CHOICES = [30, 15, 10, 5];

export interface Conditions {
  /** -100 … 100 %. */
  brightness: number;
  /** 0 … 10 px at 720p, scaled with the resolution. */
  blur: number;
  /** 0 … 100 %. */
  noise: number;
  /** -25 … 25 % of the frame. */
  shiftX: number;
  shiftY: number;
}

export const NEUTRAL: Conditions = { brightness: 0, blur: 0, noise: 0, shiftX: 0, shiftY: 0 };

export interface Snapshot {
  path: string;
  at: string;
}

export interface CameraState {
  bridge: 'unknown' | 'up' | 'down';
  mode: BridgeMode;
  /** Programs reading /stream right now. */
  clients: number;
  datasetDir: string;
  results: ScoredResult[];
  rejected: number;
  lastRejection: string | null;
  sourceName: string;
  sidecar: Sidecar | null;
  sidecarName: string | null;
  sidecarErrors: string[];
  resolution: Resolution;
  fps: number;
  cond: Conditions;
  snapshots: Snapshot[];
}

/** One entry of the bridge's /poll answer. */
export interface PolledResult {
  id: number;
  received_at: string;
  video_time: number | null;
  ok: boolean;
  errors?: string[];
  body: unknown;
}

export interface Poll {
  instanceId: string;
  mode: BridgeMode;
  clients: number;
  datasetDir: string;
  results: PolledResult[];
}

const MAX_RESULTS = 5000;
export const DEMO_NAME = 'demo: dolly wheels';

export class CameraSimulator extends Simulator<CameraState> {
  readonly meta: SimulatorMeta = {
    id: 'camera',
    name: 'Camera (Webcam)',
    category: 'Vision',
    icon: 'camera',
    tagline: 'A webcam your OpenCV / YOLO program reads as an MJPEG stream; its verdicts are scored against the video’s key.',
    description:
      'Stands in for the USB webcam of the AI Vision class. A scenario video plays in the workspace — a built-in demo or your own file — with brightness, blur, noise and a shifted view to vary it, and a local bridge serves it as MJPEG that cv2.VideoCapture opens like a camera. Your program POSTs each verdict back; the dashboard scores it against the answer key in the video’s sidecar (missed defects, false alarms, a 2×2 table) and drives a stack light. Frames can be saved to a dataset folder for training, and the same dashboard serves a real webcam with the bridge in --results-only mode.',
    protocols: ['MJPEG over HTTP', 'HTTP POST'],
  };

  readonly configFields: ConfigField[] = [
    {
      key: 'bridgeUrl',
      label: 'Bridge URL',
      type: 'text',
      default: 'http://127.0.0.1:8203',
      mono: true,
      hint: 'Start it with node camera-bridge.mjs (or npm run camera-bridge in the repo)',
    },
  ];

  readonly actions: ActionDef[] = [
    { id: 'clear-results', label: 'Clear results', tone: 'danger', hint: 'Empty the dashboard and the 2×2 table' },
    { id: 'reset', label: 'Reset view', tone: 'danger', hint: 'Clear the results and put the conditions back to neutral' },
  ];

  /** Overridable so the check never touches the network. */
  fetchPoll: (url: string, after: number) => Promise<Poll | null> = async (url, after) => {
    try {
      const res = await fetch(`${url}/poll?after=${after}`, { cache: 'no-store' });
      return res.ok ? ((await res.json()) as Poll) : null;
    } catch {
      return null;
    }
  };

  private poller: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private cursor = 0;
  private instanceId = '';

  protected initialState(): CameraState {
    return {
      bridge: 'unknown',
      mode: 'stream',
      clients: 0,
      datasetDir: '',
      results: [],
      rejected: 0,
      lastRejection: null,
      sourceName: DEMO_NAME,
      sidecar: DEMO_SIDECAR,
      sidecarName: 'demo.sidecar.json',
      sidecarErrors: [],
      resolution: '1280x720',
      fps: 30,
      cond: { ...NEUTRAL },
      snapshots: [],
    };
  }

  bridgeUrl() {
    return (this.cfg('bridgeUrl') || 'http://127.0.0.1:8203').replace(/\/+$/, '');
  }

  protected onConfigApplied() {
    // Another bridge URL may be another bridge: read its results from the start.
    this.cursor = 0;
    this.instanceId = '';
    this.startPolling();
  }

  private startPolling() {
    if (!this.poller) this.poller = this.every(300, () => void this.poll());
    void this.poll();
  }

  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const answer = await this.fetchPoll(this.bridgeUrl(), this.cursor);
      if (!answer) {
        if (this.state.bridge !== 'down') this.setState({ bridge: 'down', clients: 0 });
        return;
      }
      this.ingest(answer);
    } finally {
      this.polling = false;
    }
  }

  /** Applies one /poll answer: the bridge's status and any new results, scored now. */
  ingest(answer: Poll) {
    if (answer.instanceId !== this.instanceId) {
      // A restarted bridge counts from 1 again.
      this.instanceId = answer.instanceId;
      this.cursor = 0;
    }
    const fresh: ScoredResult[] = [];
    let { rejected, lastRejection } = this.state;
    for (const r of answer.results) {
      if (r.id <= this.cursor) continue;
      this.cursor = r.id;
      if (!r.ok) {
        rejected++;
        lastRejection = (r.errors ?? []).join('; ');
        this.emit('RESULT_REJECTED', { errors: r.errors ?? [], body: r.body as Record<string, unknown> }, {
          tone: 'error',
          summary: `Result rejected (400): ${lastRejection}`,
        });
        continue;
      }
      const body = r.body as DetectionResult;
      const key = answer.mode === 'stream' ? (keyAt(this.state.sidecar, r.video_time)?.label ?? null) : null;
      fresh.push({ id: r.id, receivedAt: r.received_at, videoTime: r.video_time, key, body });
      this.emit('RESULT_RECEIVED', body as unknown as Record<string, unknown>, {
        tone: key && key !== body.result ? 'warn' : body.result === 'OK' ? 'ok' : 'error',
        summary:
          `frame ${body.frame_id} · ${body.result} · ${body.detections.length} detection(s)` +
          (r.video_time === null ? '' : ` @ ${r.video_time.toFixed(2)} s`) +
          (key ? ` · key ${key}` : ''),
      });
    }
    this.setState({
      bridge: 'up',
      mode: answer.mode,
      clients: answer.clients,
      datasetDir: answer.datasetDir,
      results: fresh.length ? [...this.state.results, ...fresh].slice(-MAX_RESULTS) : this.state.results,
      rejected,
      lastRejection,
    });
  }

  // --- what the pump and the panels change ---------------------------------------------------------

  setSource(name: string, sidecar: Sidecar | null, sidecarName: string | null, errors: string[] = []) {
    this.setState({ sourceName: name, sidecar, sidecarName, sidecarErrors: errors });
  }

  /** Loads a sidecar file for the current video. */
  loadSidecar(name: string, text: string) {
    const { sidecar, errors } = parseSidecar(text);
    this.setState({ sidecar, sidecarName: name, sidecarErrors: errors });
  }

  setStream(resolution: Resolution, fps: number) {
    this.setState({ resolution, fps: FPS_CHOICES.includes(fps) ? fps : 30 });
  }

  setCondition(patch: Partial<Conditions>) {
    this.setState({ cond: { ...this.state.cond, ...patch } });
  }

  size(): [number, number] {
    return this.state.resolution === '640x480' ? [640, 480] : [1280, 720];
  }

  async snapshot(split: 'latih' | 'validasi', label: string): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await fetch(`${this.bridgeUrl()}/snapshot?split=${split}&label=${encodeURIComponent(label)}`, { method: 'POST' });
      const body = (await res.json()) as { path?: string; error?: string };
      if (!res.ok || !body.path) return { ok: false, message: body.error ?? `bridge answered ${res.status}` };
      this.setState({ snapshots: [{ path: body.path, at: new Date().toISOString() }, ...this.state.snapshots].slice(0, 50) });
      return { ok: true, message: body.path };
    } catch (error) {
      return { ok: false, message: `bridge unreachable: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  halt() {
    this.stop(this.poller);
    this.poller = null;
  }

  protected onAction(id: string) {
    if (id === 'clear-results') this.setState({ results: [], rejected: 0, lastRejection: null });
  }

  reset() {
    const keep = this.state;
    super.reset();
    this.poller = null;
    // The source and its key are what is loaded, not view state.
    this.setState({ sourceName: keep.sourceName, sidecar: keep.sidecar, sidecarName: keep.sidecarName, sidecarErrors: keep.sidecarErrors });
    // The cursor stays, so results the bridge already handed over do not come back.
    this.startPolling();
  }

  stateRows(): StateRow[] {
    const s = this.state;
    const t = tally(s.results);
    return [
      { label: 'Bridge', value: s.bridge === 'up' ? s.mode : s.bridge, tone: s.bridge === 'up' ? 'ok' : 'warn' },
      { label: 'Stream', value: `${s.resolution} @ ${s.fps} fps`, mono: true },
      { label: 'Programs reading', value: String(s.clients), mono: true },
      { label: 'Inspected', value: String(t.inspected), mono: true },
      { label: 'Missed defects', value: String(t.missed), tone: t.missed ? 'error' : 'ok', mono: true },
      { label: 'False alarms', value: String(t.falseAlarm), tone: t.falseAlarm ? 'warn' : 'ok', mono: true },
    ];
  }

  samplePayload(): Record<string, unknown> {
    return {
      camera: 'CAM-01',
      frame_id: 1532,
      timestamp: '2026-12-10T08:15:30Z',
      result: 'NG',
      detections: [{ class: 'roda', confidence: 0.91, box: [412, 288, 96, 94] }],
    };
  }
}
