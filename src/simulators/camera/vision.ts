/**
 * The camera simulator's bookkeeping, free of the DOM so `npm run check` can
 * test it: the sidecar that keys a video, scoring a detection result against
 * that key, the 2×2 tally and the exports.
 *
 * Sidecar, one per video:
 *   { "segments": [ { "from": 0.0, "to": 2.5, "label": "OK", "classes": ["roda"] } ] }
 * `from` is inclusive, `to` exclusive, both in seconds of video time.
 */

export type Verdict = 'OK' | 'NG';

export interface Segment {
  from: number;
  to: number;
  label: Verdict;
  classes: string[];
}

export interface Sidecar {
  segments: Segment[];
}

export interface SidecarLoad {
  sidecar: Sidecar;
  errors: string[];
}

/** Reads a sidecar. Bad segments are dropped with a reason; the rest still key the video. */
export function parseSidecar(input: string | unknown): SidecarLoad {
  let doc: unknown = input;
  if (typeof input === 'string') {
    try {
      doc = JSON.parse(input);
    } catch (error) {
      return { sidecar: { segments: [] }, errors: [`not valid JSON: ${(error as Error).message}`] };
    }
  }
  const raw = (doc as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(raw)) return { sidecar: { segments: [] }, errors: ['"segments" must be an array'] };
  const errors: string[] = [];
  const segments: Segment[] = [];
  raw.forEach((s: unknown, i) => {
    const seg = s as Partial<Record<keyof Segment, unknown>> | null;
    const at = `segment ${i + 1}`;
    if (!seg || typeof seg !== 'object') return void errors.push(`${at}: not an object`);
    const { from, to, label, classes } = seg;
    if (typeof from !== 'number' || typeof to !== 'number' || !Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from)
      return void errors.push(`${at}: "from" and "to" must be seconds with 0 ≤ from < to`);
    if (label !== 'OK' && label !== 'NG') return void errors.push(`${at}: "label" must be "OK" or "NG"`);
    if (classes !== undefined && !(Array.isArray(classes) && classes.every((c) => typeof c === 'string')))
      return void errors.push(`${at}: "classes" must be a list of strings`);
    segments.push({ from, to, label, classes: (classes as string[] | undefined) ?? [] });
  });
  segments.sort((a, b) => a.from - b.from);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].from < segments[i - 1].to) {
      errors.push(`segments at ${segments[i - 1].from}s and ${segments[i].from}s overlap: the later one is dropped`);
      segments.splice(i--, 1);
    }
  }
  return { sidecar: { segments }, errors };
}

/** The answer key at a video time, or null where the sidecar says nothing. */
export function keyAt(sidecar: Sidecar | null, t: number | null): Segment | null {
  if (!sidecar || t === null) return null;
  return sidecar.segments.find((s) => t >= s.from && t < s.to) ?? null;
}

// --- results ------------------------------------------------------------------------------

export interface Detection {
  class: string;
  confidence: number;
  /** x, y, width, height in pixels of the frame the program read. */
  box: [number, number, number, number];
}

/** What a participant's program POSTs to /result (validated by the bridge). */
export interface DetectionResult {
  camera: string;
  frame_id: number;
  timestamp: string;
  result: Verdict;
  detections: Detection[];
}

/** One result as the workspace keeps it: the body plus when and where it landed. */
export interface ScoredResult {
  id: number;
  receivedAt: string;
  /** Video time of the last frame served when the result arrived; null without a stream. */
  videoTime: number | null;
  key: Verdict | null;
  body: DetectionResult;
}

export const topConfidence = (r: DetectionResult): number | null =>
  r.detections.length ? Math.max(...r.detections.map((d) => d.confidence)) : null;

export interface Tally {
  inspected: number;
  ok: number;
  ng: number;
  /** Key NG, result OK — a defect that got through. */
  missed: number;
  /** Key OK, result NG — a good part rejected. */
  falseAlarm: number;
  /** Key OK, result OK. */
  okOk: number;
  /** Key NG, result NG. */
  ngNg: number;
  /** Results that landed where the sidecar has no key. */
  unkeyed: number;
}

export function tally(results: readonly ScoredResult[]): Tally {
  const t: Tally = { inspected: 0, ok: 0, ng: 0, missed: 0, falseAlarm: 0, okOk: 0, ngNg: 0, unkeyed: 0 };
  for (const r of results) {
    const got = r.body.result;
    t.inspected++;
    if (got === 'OK') t.ok++;
    else t.ng++;
    if (r.key === null) t.unkeyed++;
    else if (r.key === 'OK') got === 'OK' ? t.okOk++ : t.falseAlarm++;
    else got === 'NG' ? t.ngNg++ : t.missed++;
  }
  return t;
}

const csvCell = (v: string | number | null) => {
  const s = v === null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const csv = (rows: (string | number | null)[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

export function resultsCsv(results: readonly ScoredResult[]): string {
  return csv([
    ['received_at', 'video_time', 'key', 'result', 'confidence', 'frame_id', 'camera', 'classes'],
    ...results.map((r) => [
      r.receivedAt,
      r.videoTime === null ? null : r.videoTime.toFixed(3),
      r.key,
      r.body.result,
      topConfidence(r.body),
      r.body.frame_id,
      r.body.camera,
      [...new Set(r.body.detections.map((d) => d.class))].join(' '),
    ]),
  ]);
}

/** The 2×2 table: rows are the key, columns the program's result. */
export function summaryCsv(t: Tally): string {
  return csv([
    ['key \\ result', 'OK', 'NG'],
    ['OK', t.okOk, t.falseAlarm],
    ['NG', t.missed, t.ngNg],
    ['no key', t.unkeyed, ''],
  ]);
}

export function resultsJson(results: readonly ScoredResult[]): string {
  const t = tally(results);
  return JSON.stringify(
    {
      summary: { inspected: t.inspected, ok: t.ok, ng: t.ng, missed_defects: t.missed, false_alarms: t.falseAlarm, ok_ok: t.okOk, ng_ng: t.ngNg, no_key: t.unkeyed },
      results: results.map((r) => ({
        received_at: r.receivedAt,
        video_time: r.videoTime,
        key: r.key,
        result: r.body.result,
        confidence: topConfidence(r.body),
        frame_id: r.body.frame_id,
        camera: r.body.camera,
        detections: r.body.detections,
      })),
    },
    null,
    2,
  );
}

// --- the demo clip ----------------------------------------------------------------------------

/** Each dolly is centred in the frame in the middle of its 4 s slot. */
export const DEMO_SLOT_S = 4;
/** true = all four wheels; a number = the wheel (0–3, left to right) that is missing. */
export const DEMO_DOLLIES: (true | number)[] = [true, true, 1, true, 3, true];
export const DEMO_DURATION_S = DEMO_SLOT_S * DEMO_DOLLIES.length;

/** The demo's sidecar, as a file for a real video would hold it. */
export const DEMO_SIDECAR: Sidecar = {
  segments: DEMO_DOLLIES.map((d, i) => ({
    from: i * DEMO_SLOT_S,
    to: (i + 1) * DEMO_SLOT_S,
    label: d === true ? 'OK' : 'NG',
    classes: ['dolly', 'roda'],
  })),
};
