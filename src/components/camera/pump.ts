import type { CameraSimulator, Conditions } from '../../simulators/camera/camera';
import { DEMO_DOLLIES, DEMO_DURATION_S, DEMO_SLOT_S } from '../../simulators/camera/vision';

/**
 * The frame pump: plays the scenario, draws each frame with the chosen
 * conditions onto a canvas at the stream's size and rate, and posts it to the
 * bridge as a JPEG. That canvas is exactly what the participant's program
 * receives; the workspace shows the same element.
 *
 * It is a module-level singleton, so the stream keeps going while the user
 * looks at another page — a program reading it should not freeze because a tab
 * changed route. (A hidden browser tab still slows timers; the bridge then
 * repeats the last frame, as a stalled camera would.)
 */

export interface Clip {
  readonly name: string;
  duration(): number;
  time(): number;
  playing(): boolean;
  play(): void;
  pause(): void;
  seek(t: number): void;
  rate: number;
  loop: boolean;
  /** Draws the frame at time() into a w×h area. */
  draw(ctx: CanvasRenderingContext2D, w: number, h: number): void;
  dispose(): void;
}

// --- the demo: dollies on a conveyor, some missing a wheel ------------------------------------------

/** Each dolly crosses the 1280-wide frame in exactly one slot, centred at the middle of it. */
const SPEED = 1280 / DEMO_SLOT_S;
const WHEEL_X = [-135, -45, 45, 135];

function drawDemo(ctx: CanvasRenderingContext2D, w: number, h: number, t: number) {
  const s = h / 720;
  ctx.save();
  // A 16:9 scene; a 4:3 stream sees its middle, as a sensor crop would.
  ctx.translate((w - 1280 * s) / 2, 0);
  ctx.scale(s, s);

  const wall = ctx.createLinearGradient(0, 0, 0, 470);
  wall.addColorStop(0, '#c9ced4');
  wall.addColorStop(1, '#a9b0b8');
  ctx.fillStyle = wall;
  ctx.fillRect(0, 0, 1280, 470);
  // Wall panels and a safety line, so a shifted view is visibly shifted.
  ctx.strokeStyle = 'rgba(60,70,80,.25)';
  ctx.lineWidth = 2;
  for (let x = 0; x <= 1280; x += 160) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 330);
    ctx.stroke();
  }
  ctx.fillStyle = '#e0b100';
  ctx.fillRect(0, 330, 1280, 14);
  ctx.fillStyle = '#222';
  for (let x = -20; x < 1300; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, 344);
    ctx.lineTo(x + 14, 330);
    ctx.lineTo(x + 28, 330);
    ctx.lineTo(x + 14, 344);
    ctx.fill();
  }
  ctx.fillStyle = '#3a4048';
  ctx.font = 'bold 22px sans-serif';
  ctx.fillText('LINE 2 · WHEEL CHECK', 40, 60);

  // Conveyor: frame, belt with moving cleats, rollers.
  ctx.fillStyle = '#5b636c';
  ctx.fillRect(0, 470, 1280, 250);
  ctx.fillStyle = '#2b2f34';
  ctx.fillRect(0, 488, 1280, 26);
  ctx.fillStyle = '#3c4249';
  const shift = (t * SPEED) % 80;
  for (let x = -80 + shift; x < 1300; x += 80) ctx.fillRect(x, 488, 6, 26);
  ctx.fillStyle = '#8a929b';
  for (let x = 40; x < 1280; x += 120) {
    ctx.beginPath();
    ctx.arc(x, 545, 18, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#4a5158';
  ctx.fillRect(0, 600, 1280, 120);

  // The dollies that overlap the frame now.
  DEMO_DOLLIES.forEach((full, i) => {
    const cx = 640 + (t - (i * DEMO_SLOT_S + DEMO_SLOT_S / 2)) * SPEED;
    if (cx < -260 || cx > 1540) return;
    drawDolly(ctx, cx, full === true ? -1 : full, t, i + 1);
  });
  ctx.restore();
}

function drawDolly(ctx: CanvasRenderingContext2D, cx: number, missing: number, t: number, n: number) {
  // Handle.
  ctx.strokeStyle = '#3d4650';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(cx - 175, 410);
  ctx.lineTo(cx - 195, 250);
  ctx.lineTo(cx - 160, 250);
  ctx.stroke();
  // Load: two cartons.
  ctx.fillStyle = '#b88a55';
  ctx.fillRect(cx - 150, 300, 140, 108);
  ctx.fillRect(cx + 0, 320, 150, 88);
  ctx.strokeStyle = '#8b6234';
  ctx.lineWidth = 3;
  ctx.strokeRect(cx - 150, 300, 140, 108);
  ctx.strokeRect(cx + 0, 320, 150, 88);
  // Deck.
  ctx.fillStyle = '#e57a1f';
  ctx.fillRect(cx - 180, 408, 360, 30);
  ctx.fillStyle = '#b85a0c';
  ctx.fillRect(cx - 180, 432, 360, 6);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 18px monospace';
  ctx.fillText(`DOLLY-${String(n).padStart(2, '0')}`, cx - 50, 429);
  // Casters: bracket + wheel, or a bare bracket where a wheel is missing.
  WHEEL_X.forEach((dx, w) => {
    const x = cx + dx;
    ctx.fillStyle = '#5c646c';
    ctx.fillRect(x - 12, 438, 24, 14);
    if (w === missing) {
      ctx.fillStyle = '#7b838b';
      ctx.fillRect(x - 3, 452, 6, 10);
      return;
    }
    ctx.fillStyle = '#1d2024';
    ctx.beginPath();
    ctx.arc(x, 466, 22, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#9aa3ad';
    ctx.beginPath();
    ctx.arc(x, 466, 9, 0, Math.PI * 2);
    ctx.fill();
    // A spoke turning with the travel, so motion blur and frame steps show.
    const a = ((t * SPEED) / 22) % (Math.PI * 2);
    ctx.strokeStyle = '#9aa3ad';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(x, 466);
    ctx.lineTo(x + Math.cos(a) * 19, 466 + Math.sin(a) * 19);
    ctx.stroke();
  });
}

/** The built-in synthetic clip, played on its own clock. */
export class DemoClip implements Clip {
  readonly name = 'demo';
  loop = true;
  private speed = 1;
  private base = 0;
  private startedAt: number | null = performance.now();

  duration() {
    return DEMO_DURATION_S;
  }

  time() {
    if (this.startedAt === null) return this.base;
    const t = this.base + ((performance.now() - this.startedAt) / 1000) * this.speed;
    if (t < DEMO_DURATION_S) return t;
    if (this.loop) return t % DEMO_DURATION_S;
    this.base = DEMO_DURATION_S - 1e-3;
    this.startedAt = null;
    return this.base;
  }

  playing() {
    return this.startedAt !== null;
  }

  play() {
    if (this.playing()) return;
    if (this.base >= DEMO_DURATION_S - 0.01) this.base = 0;
    this.startedAt = performance.now();
  }

  pause() {
    this.base = this.time();
    this.startedAt = null;
  }

  seek(t: number) {
    this.base = Math.min(Math.max(0, t), DEMO_DURATION_S - 1e-3);
    if (this.startedAt !== null) this.startedAt = performance.now();
  }

  get rate() {
    return this.speed;
  }

  set rate(r: number) {
    this.base = this.time();
    if (this.startedAt !== null) this.startedAt = performance.now();
    this.speed = r;
  }

  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    drawDemo(ctx, w, h, this.time());
  }

  dispose() {}
}

/** A local video file, played by a muted <video> that is never shown itself. */
export class VideoClip implements Clip {
  readonly video = document.createElement('video');

  constructor(
    readonly name: string,
    private readonly url: string,
  ) {
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.loop = true;
    this.video.src = url;
    void this.video.play().catch(() => {});
  }

  get rate() {
    return this.video.playbackRate;
  }

  set rate(r: number) {
    this.video.playbackRate = r;
  }

  get loop() {
    return this.video.loop;
  }

  set loop(v: boolean) {
    this.video.loop = v;
  }

  duration() {
    return Number.isFinite(this.video.duration) ? this.video.duration : 0;
  }

  time() {
    return this.video.currentTime;
  }

  playing() {
    return !this.video.paused && !this.video.ended;
  }

  play() {
    void this.video.play().catch(() => {});
  }

  pause() {
    this.video.pause();
  }

  seek(t: number) {
    this.video.currentTime = Math.min(Math.max(0, t), this.duration());
  }

  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (!vw || !vh) return;
    // Cover: fill the frame and crop the overflow, as a camera sensor would.
    const k = Math.max(w / vw, h / vh);
    ctx.drawImage(this.video, (w - vw * k) / 2, (h - vh * k) / 2, vw * k, vh * k);
  }

  dispose() {
    this.video.pause();
    this.video.removeAttribute('src');
    URL.revokeObjectURL(this.url);
  }
}

// --- the pump ----------------------------------------------------------------------------------------

/** One frame of grey sensor noise, made once per resolution. */
function noiseFrame(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  const img = ctx.createImageData(w, h);
  const px = new Uint32Array(img.data.buffer);
  for (let i = 0; i < px.length; i++) {
    const v = (Math.random() * 256) | 0;
    px[i] = 0xff000000 | (v << 16) | (v << 8) | v;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export class Pump {
  readonly canvas = document.createElement('canvas');
  /**
   * A CPU-backed canvas: every frame is read back for the JPEG, and reading a
   * GPU canvas back each frame costs far more than drawing it in memory.
   */
  private readonly ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
  /** Scratch canvas for the blur: drawn small, then scaled back up. */
  private readonly small = document.createElement('canvas');
  /** A few noise frames, drawn in turn so the grain moves like a sensor's. */
  private noise: HTMLCanvasElement[] = [];
  clip: Clip = new DemoClip();
  private timer: ReturnType<typeof setInterval> | null = null;
  private armedFps = 0;
  private busy = false;
  private busySince = 0;
  /** Encoding copy: toBlob waits for idle time, which a busy page may never give. */
  private readonly encoder = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1);
  /** When the bridge last accepted frames, for the rate shown on screen. */
  private sentAt: number[] = [];
  lastError = '';
  /** Video time of the frame on the canvas now. */
  shownTime = 0;

  constructor(private readonly sim: CameraSimulator) {}

  start() {
    const fps = this.sim.state.fps;
    if (this.timer && fps === this.armedFps) return;
    if (this.timer) clearInterval(this.timer);
    this.armedFps = fps;
    this.timer = setInterval(() => this.tick(), Math.round(1000 / fps));
  }

  /** Frames the bridge accepted in the last second. */
  rate() {
    const since = performance.now() - 1000;
    this.sentAt = this.sentAt.filter((t) => t > since);
    return this.sentAt.length;
  }

  setClip(clip: Clip) {
    this.clip.dispose();
    this.clip = clip;
  }

  private tick() {
    if (this.sim.state.fps !== this.armedFps) this.start();
    const [w, h] = this.sim.size();
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.shownTime = this.clip.time();
    this.render(w, h, this.sim.state.cond);
    const st = this.sim.state;
    if (st.bridge !== 'up' || st.mode !== 'stream') return;
    // One frame in flight; a stuck one is given up after 3 s rather than stopping the stream.
    if (this.busy && performance.now() - this.busySince < 3000) return;
    this.busy = true;
    this.busySince = performance.now();
    const videoTime = this.shownTime;
    this.encode(w, h)
      .then((blob) =>
        fetch(`${this.sim.bridgeUrl()}/frame`, {
          method: 'POST',
          body: blob,
          headers: { 'Content-Type': 'image/jpeg', 'X-Video-Time': videoTime.toFixed(3), 'X-Fps': String(st.fps) },
        }),
      )
      .then((res) => {
        if (res.ok) this.sentAt.push(performance.now());
        this.lastError = res.ok ? '' : `bridge answered ${res.status}`;
      })
      .catch((error: unknown) => (this.lastError = error instanceof Error ? error.message : String(error)))
      .finally(() => (this.busy = false));
  }

  private encode(w: number, h: number): Promise<Blob> {
    const enc = this.encoder;
    if (!enc) {
      return new Promise((resolve, reject) => this.canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/jpeg', 0.85));
    }
    if (enc.width !== w || enc.height !== h) {
      enc.width = w;
      enc.height = h;
    }
    (enc.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D).drawImage(this.canvas, 0, 0);
    return enc.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  }

  /**
   * The conditions are built from plain draws, not ctx.filter: a canvas filter
   * on every 720p frame is too slow without a GPU and stalls the page.
   */
  private render(w: number, h: number, c: Conditions) {
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    ctx.translate((c.shiftX / 100) * w, (c.shiftY / 100) * h);
    this.clip.draw(ctx, w, h);
    ctx.restore();
    if (c.blur > 0) {
      // Down to 1/(1+r) and back up with smoothing: a box-like blur of about r px at 720p.
      const k = 1 / (1 + (c.blur * h) / 720);
      const sw = Math.max(1, Math.round(w * k));
      const sh = Math.max(1, Math.round(h * k));
      if (this.small.width !== sw || this.small.height !== sh) {
        this.small.width = sw;
        this.small.height = sh;
      }
      const sx = this.small.getContext('2d', { willReadFrequently: true })!;
      sx.drawImage(this.canvas, 0, 0, sw, sh);
      ctx.drawImage(this.small, 0, 0, w, h);
    }
    if (c.brightness) {
      ctx.save();
      if (c.brightness < 0) {
        ctx.fillStyle = `rgba(0,0,0,${-c.brightness / 100})`;
      } else {
        ctx.globalCompositeOperation = 'lighter';
        const v = Math.round((c.brightness / 100) * 255);
        ctx.fillStyle = `rgb(${v},${v},${v})`;
      }
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
    if (c.noise > 0) {
      // A plain blit: blend modes and patterns over a whole 720p frame are slow on some machines.
      if (this.noise[0]?.width !== w || this.noise[0]?.height !== h) this.noise = [0, 1, 2].map(() => noiseFrame(w, h));
      ctx.save();
      ctx.globalAlpha = (c.noise / 100) * 0.5;
      ctx.drawImage(this.noise[(Math.random() * this.noise.length) | 0], 0, 0);
      ctx.restore();
    }
  }
}

let pump: Pump | null = null;

/** The one pump, created the first time the workspace opens. */
export function getPump(sim: CameraSimulator): Pump {
  pump ??= new Pump(sim);
  pump.start();
  return pump;
}
