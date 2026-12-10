#!/usr/bin/env node
/**
 * Camera bridge — the network half of the Camera (Webcam) simulator.
 *
 * The workspace plays a scenario video, draws each frame on a canvas and posts
 * it here as a JPEG. The bridge serves those frames as an MJPEG stream that an
 * OpenCV program opens like a camera, and collects the program's verdicts for
 * the workspace to score:
 *
 *   GET  /stream     multipart/x-mixed-replace MJPEG — cv2.VideoCapture("http://127.0.0.1:8203/stream")
 *   GET  /frame.jpg  the latest frame, once
 *   POST /result     a detection result (JSON), stamped with the video time of the last frame served
 *   POST /snapshot   ?split=latih|validasi&label=<name>: saves the latest frame under ./dataset/<split>/<label>/
 *   POST /frame      (the workspace) one JPEG frame; headers X-Video-Time and X-Fps
 *   GET  /poll       (the workspace) status, plus the results after ?after=<id>
 *
 * Usage (Node 20+, built-ins only):
 *
 *   node camera-bridge.mjs                       127.0.0.1:8203, dataset in ./dataset
 *   node camera-bridge.mjs --results-only        no stream: a real webcam feeds the program, the dashboard still scores
 *   node camera-bridge.mjs --http-port 8303      or CAM_HTTP_PORT=8303
 *   node camera-bridge.mjs --dataset ./images    where snapshots go
 *   node camera-bridge.mjs --allow-origin https://lab.example.com
 *   node camera-bridge.mjs --check               self-check, then exit
 *
 * It listens on 127.0.0.1 only and answers only pages from this site or
 * localhost (programs and curl send no Origin and are always served).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const VERSION = '1';
const FRAME_MAX = 8 * 1024 * 1024;
const RESULT_MAX = 256 * 1024;
const KEEP_RESULTS = 2000;
const POLL_BATCH = 500;
const BOUNDARY = 'stechoqframe';

function arg(name) {
  const flag = `--${name}`;
  const at = process.argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (at < 0) return undefined;
  return process.argv[at].includes('=') ? process.argv[at].split('=').slice(1).join('=') : process.argv[at + 1];
}

const EXTRA_ORIGINS = process.argv.flatMap((a, i) =>
  a === '--allow-origin' ? [process.argv[i + 1]] : a.startsWith('--allow-origin=') ? [a.split('=').slice(1).join('=')] : [],
);

/** Pages allowed to drive the bridge: this site (and its previews), localhost, and any --allow-origin. */
export function originAllowed(origin) {
  if (!origin) return true; // a Python program, curl — not a browser page
  if (EXTRA_ORIGINS.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
    return u.protocol === 'https:' && (u.hostname === 'stchardwaresimulation.pages.dev' || u.hostname.endsWith('.stchardwaresimulation.pages.dev'));
  } catch {
    return false;
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * The result format the dashboard scores:
 *   { "camera": "CAM-01", "frame_id": 1532, "timestamp": "2026-12-10T08:15:30Z", "result": "NG",
 *     "detections": [ { "class": "roda", "confidence": 0.91, "box": [412, 288, 96, 94] } ] }
 * Returns the list of problems; empty means valid.
 */
export function validateResult(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['the body must be a JSON object'];
  const errors = [];
  if (typeof v.camera !== 'string' || !v.camera.trim()) errors.push('"camera" must be a non-empty string, e.g. "CAM-01"');
  if (!Number.isInteger(v.frame_id) || v.frame_id < 0) errors.push('"frame_id" must be a whole number ≥ 0 (your program’s frame counter)');
  if (typeof v.timestamp !== 'string' || !ISO_TIME.test(v.timestamp) || Number.isNaN(Date.parse(v.timestamp)))
    errors.push('"timestamp" must be an ISO 8601 time, e.g. "2026-12-10T08:15:30Z"');
  if (v.result !== 'OK' && v.result !== 'NG') errors.push('"result" must be "OK" or "NG"');
  if (!Array.isArray(v.detections)) errors.push('"detections" must be a list (empty when nothing was found)');
  else
    v.detections.forEach((d, i) => {
      const at = `detections[${i}]`;
      if (!d || typeof d !== 'object') return void errors.push(`${at} must be an object`);
      if (typeof d.class !== 'string' || !d.class) errors.push(`${at}.class must be a non-empty string`);
      if (typeof d.confidence !== 'number' || !(d.confidence >= 0 && d.confidence <= 1)) errors.push(`${at}.confidence must be a number from 0 to 1`);
      const b = d.box;
      if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => typeof n === 'number' && Number.isFinite(n)) || b[2] < 0 || b[3] < 0)
        errors.push(`${at}.box must be [x, y, width, height] in pixels`);
    });
  return errors;
}

const SPLITS = ['latih', 'validasi'];
const LABEL = /^[A-Za-z0-9_-]{1,40}$/;

/** The next free <label>_NNNN.jpg in a folder. */
function nextName(dir, label) {
  const used = fs.existsSync(dir)
    ? fs.readdirSync(dir).map((f) => new RegExp(`^${label}_(\\d+)\\.jpe?g$`).exec(f)?.[1]).filter(Boolean).map(Number)
    : [];
  return `${label}_${String((used.length ? Math.max(...used) : 0) + 1).padStart(4, '0')}.jpg`;
}

/** One bridge: its HTTP server and the frame / results it holds. */
export function createBridge({ resultsOnly = false, datasetDir = path.resolve('dataset'), log = () => {} } = {}) {
  const instanceId = randomUUID();
  const mode = resultsOnly ? 'results-only' : 'stream';
  /** @type {{ jpeg: Buffer, videoTime: number | null, at: number } | null} */
  let latest = null;
  let servedTime = null;
  let fps = 30;
  let pacer = null;
  let framesIn = 0;
  let framesOut = 0;
  let nextId = 1;
  const results = [];
  const clients = new Set();

  function cors(req) {
    const origin = req.headers.origin;
    if (!origin || !originAllowed(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Video-Time, X-Fps',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    };
  }

  function reply(req, res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) });
    res.end(value === undefined ? '' : JSON.stringify(value));
  }

  /** Writes the latest frame to every reader at the stream's own pace, as a camera would. */
  function pace() {
    clearInterval(pacer);
    pacer = setInterval(() => {
      if (!latest) return;
      servedTime = latest.videoTime;
      const head = Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${latest.jpeg.length}\r\n\r\n`);
      for (const res of clients) {
        if (res.writableNeedDrain) continue; // a slow reader skips frames instead of piling them up
        res.write(head);
        res.write(latest.jpeg);
        res.write('\r\n');
        framesOut++;
      }
    }, Math.round(1000 / fps));
  }

  function readBody(req, max) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > max) {
          resolve(null);
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });
  }

  const noStream = (req, res) => reply(req, res, 409, { error: 'results-only mode: there is no stream — the program reads the real webcam' });

  const server = http.createServer(async (req, res) => {
    if (!originAllowed(req.headers.origin))
      return reply(req, res, 403, { error: `origin ${req.headers.origin} is not allowed — start the bridge with --allow-origin ${req.headers.origin}` });
    const url = new URL(req.url ?? '/', `http://${HOST}`);
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'OPTIONS') return reply(req, res, 204);

    if (route === 'GET /health' || route === 'GET /') {
      return reply(req, res, 200, {
        ok: true,
        instanceId,
        version: VERSION,
        mode,
        fps,
        clients: clients.size,
        framesIn,
        framesOut,
        lastFrameAgeMs: latest ? Date.now() - latest.at : null,
        results: results.length,
        datasetDir,
        endpoints: ['GET /stream', 'GET /frame.jpg', 'POST /result', 'POST /snapshot?split=latih|validasi&label=<name>'],
      });
    }

    if (route === 'GET /poll') {
      const after = Number(url.searchParams.get('after')) || 0;
      return reply(req, res, 200, {
        instanceId,
        mode,
        clients: clients.size,
        datasetDir,
        results: results.filter((r) => r.id > after).slice(0, POLL_BATCH),
      });
    }

    if (route === 'POST /frame') {
      if (resultsOnly) return noStream(req, res);
      const jpeg = await readBody(req, FRAME_MAX);
      if (!jpeg || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return reply(req, res, 400, { error: 'body must be one JPEG image' });
      const t = Number(req.headers['x-video-time']);
      latest = { jpeg, videoTime: Number.isFinite(t) ? t : null, at: Date.now() };
      framesIn++;
      const f = Math.round(Number(req.headers['x-fps']));
      if (f >= 1 && f <= 60 && f !== fps) {
        fps = f;
        pace();
      }
      return reply(req, res, 204);
    }

    if (route === 'GET /stream') {
      if (resultsOnly) return noStream(req, res);
      res.writeHead(200, {
        'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
        'Cache-Control': 'no-store, no-cache',
        Pragma: 'no-cache',
        Connection: 'close',
        ...cors(req),
      });
      clients.add(res);
      log(`program connected to /stream (${clients.size} reading)`);
      req.on('close', () => {
        clients.delete(res);
        log(`program left /stream (${clients.size} reading)`);
      });
      return;
    }

    if (route === 'GET /frame.jpg') {
      if (resultsOnly) return noStream(req, res);
      if (!latest) return reply(req, res, 503, { error: 'no frame yet — open the Camera workspace and play a video' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': latest.jpeg.length, 'Cache-Control': 'no-store', ...cors(req) });
      return res.end(latest.jpeg);
    }

    if (route === 'POST /result') {
      const raw = await readBody(req, RESULT_MAX);
      const videoTime = resultsOnly ? null : (servedTime ?? latest?.videoTime ?? null);
      let body;
      let errors;
      if (!raw) errors = [`the body is missing or larger than ${RESULT_MAX / 1024} KB`];
      else {
        try {
          body = JSON.parse(raw.toString('utf8'));
          errors = validateResult(body);
        } catch {
          errors = ['the body is not valid JSON'];
        }
      }
      const entry = { id: nextId++, received_at: new Date().toISOString(), video_time: videoTime, ok: errors.length === 0, body: body ?? null };
      if (errors.length) entry.errors = errors;
      results.push(entry);
      if (results.length > KEEP_RESULTS) results.splice(0, results.length - KEEP_RESULTS);
      if (errors.length) {
        log(`result rejected: ${errors.join('; ')}`);
        return reply(req, res, 400, { ok: false, errors });
      }
      return reply(req, res, 200, { ok: true, id: entry.id, video_time: videoTime });
    }

    if (route === 'POST /snapshot') {
      if (resultsOnly) return noStream(req, res);
      const split = url.searchParams.get('split') ?? '';
      const label = url.searchParams.get('label') ?? '';
      if (!SPLITS.includes(split)) return reply(req, res, 400, { error: 'split must be "latih" or "validasi"' });
      if (!LABEL.test(label)) return reply(req, res, 400, { error: 'label must be 1–40 letters, digits, "-" or "_"' });
      if (!latest) return reply(req, res, 503, { error: 'no frame yet — open the Camera workspace and play a video' });
      try {
        const dir = path.join(datasetDir, split, label);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, nextName(dir, label));
        fs.writeFileSync(file, latest.jpeg, { flag: 'wx' });
        log(`snapshot ${file}`);
        return reply(req, res, 200, { path: file });
      } catch (error) {
        return reply(req, res, 500, { error: `could not save the frame: ${error.message}` });
      }
    }

    reply(req, res, 404, { error: 'not found' });
  });

  if (!resultsOnly) pace();
  server.on('close', () => {
    clearInterval(pacer);
    for (const res of clients) res.destroy();
  });
  return { server, mode };
}

async function start() {
  const port = Number(arg('http-port') ?? process.env.CAM_HTTP_PORT ?? 8203);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`--http-port must be a port number (got ${arg('http-port') ?? process.env.CAM_HTTP_PORT})`);
    process.exit(2);
  }
  const resultsOnly = process.argv.includes('--results-only');
  const datasetDir = path.resolve(arg('dataset') ?? 'dataset');
  const stamp = () => new Date().toISOString().slice(11, 19);
  const { server } = createBridge({ resultsOnly, datasetDir, log: (m) => console.log(`${stamp()}  ${m}`) });
  await new Promise((resolve, reject) => {
    server.once('error', (error) =>
      reject(new Error(error.code === 'EADDRINUSE' ? `Port ${port} is in use — the camera bridge is probably already running.` : error.message)),
    );
    server.listen(port, HOST, resolve);
  });
  const base = `http://${HOST}:${server.address().port}`;
  if (resultsOnly) {
    console.log(`Camera bridge (results only) ready on ${base} — your program reads the real webcam and POSTs to ${base}/result`);
  } else {
    console.log(`Camera bridge ready on ${base} — open the Camera workspace and play a video`);
    console.log(`  OpenCV source:  cv2.VideoCapture("${base}/stream")`);
    console.log(`  Results:        POST ${base}/result`);
    console.log(`  Dataset:        ${datasetDir}`);
  }
  const stop = () => (server.close(), process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// --- self-check ------------------------------------------------------------------------------

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

const listenFree = (srv) => new Promise((resolve) => srv.listen(0, HOST, () => resolve(srv.address().port)));

function request(port, method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Reads the stream until one whole part has arrived, then hangs up. */
function firstPart(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: HOST, port, path: '/stream' }, (res) => {
      let buf = Buffer.alloc(0);
      res.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        const headEnd = buf.indexOf('\r\n\r\n');
        if (headEnd < 0) return;
        const head = buf.subarray(0, headEnd).toString('latin1');
        const len = Number(/Content-Length: (\d+)/i.exec(head)?.[1]);
        if (buf.length < headEnd + 4 + len) return;
        req.destroy();
        resolve({ type: res.headers['content-type'], head, jpeg: buf.subarray(headEnd + 4, headEnd + 4 + len) });
      });
    });
    req.on('error', reject);
    setTimeout(() => reject(new Error('no frame on /stream within 3 s')), 3000).unref();
  });
}

async function check() {
  const good = { camera: 'CAM-01', frame_id: 1532, timestamp: '2026-12-10T08:15:30Z', result: 'NG', detections: [{ class: 'roda', confidence: 0.91, box: [412, 288, 96, 94] }] };
  assert(validateResult(good).length === 0, 'the documented example is valid');
  assert(validateResult({ ...good, detections: [] }).length === 0, 'no detections is valid');
  assert(validateResult({ ...good, timestamp: '2026-12-10T08:15:30.123456+00:00' }).length === 0, 'Python isoformat() with an offset is valid');
  assert(validateResult({ ...good, result: 'ng' }).some((e) => e.includes('"result"')), 'result is OK or NG, upper case');
  assert(validateResult({ ...good, frame_id: 1.5 }).some((e) => e.includes('frame_id')), 'frame_id is a whole number');
  assert(validateResult({ ...good, timestamp: '10/12/2026' }).some((e) => e.includes('timestamp')), 'timestamp is ISO 8601');
  assert(validateResult({ ...good, camera: '' }).some((e) => e.includes('camera')), 'camera is required');
  assert(validateResult({ ...good, detections: [{ class: 'roda', confidence: 1.2, box: [1, 2, 3, 4] }] }).some((e) => e.includes('confidence')), 'confidence is 0–1');
  assert(validateResult({ ...good, detections: [{ class: 'roda', confidence: 0.5, box: [1, 2, 3] }] }).some((e) => e.includes('box')), 'box has four numbers');
  assert(validateResult({ ...good, detections: [{ class: 'roda', confidence: 0.5, box: [1, 2, -3, 4] }] }).some((e) => e.includes('box')), 'box width is not negative');
  assert(validateResult({ ...good, detections: undefined }).some((e) => e.includes('detections')), 'detections is required');
  assert(validateResult([]).length === 1 && validateResult(null).length === 1, 'the body is an object');
  assert(originAllowed(undefined) && originAllowed('http://localhost:5173') && !originAllowed('https://evil.example'), 'origins as the other bridges');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-bridge-'));
  const bridges = [];
  try {
    const stream = createBridge({ datasetDir: tmp });
    bridges.push(stream.server);
    const port = await listenFree(stream.server);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake jpeg body'), Buffer.from([0xff, 0xd9])]);

    assert((await request(port, 'POST', '/snapshot?split=latih&label=OK')).status === 503, 'no snapshot before the first frame');
    assert((await request(port, 'POST', '/frame', { body: Buffer.from('not a jpeg') })).status === 400, 'a frame must be a JPEG');
    const sent = await request(port, 'POST', '/frame', { body: jpeg, headers: { 'X-Video-Time': '2.5', 'X-Fps': '15' } });
    assert(sent.status === 204, 'the workspace posts a frame');

    const part = await firstPart(port);
    assert(part.type === `multipart/x-mixed-replace; boundary=${BOUNDARY}`, 'the stream is multipart MJPEG');
    assert(part.head.startsWith(`--${BOUNDARY}\r\nContent-Type: image/jpeg`), 'each part is a boundary and a JPEG header');
    assert(part.jpeg.equals(jpeg), 'the part carries the frame byte for byte');
    const health = (await request(port, 'GET', '/health')).json;
    assert(health.mode === 'stream' && health.fps === 15 && health.framesIn === 1 && health.framesOut >= 1, 'health reports the stream');

    const ok = await request(port, 'POST', '/result', { body: JSON.stringify(good) });
    assert(ok.status === 200 && ok.json.video_time === 2.5, 'a result is stamped with the video time of the last frame served');
    const bad = await request(port, 'POST', '/result', { body: JSON.stringify({ ...good, result: 'maybe' }) });
    assert(bad.status === 400 && bad.json.errors.length === 1, 'a bad result is refused with the reason');
    assert((await request(port, 'POST', '/result', { body: '{oops' })).json.errors[0].includes('JSON'), 'a result must be JSON');
    const poll = (await request(port, 'GET', '/poll?after=0')).json;
    assert(poll.results.length === 3 && poll.results[0].ok && !poll.results[1].ok && poll.results[1].errors.length === 1, 'the workspace sees accepted and refused results');
    assert((await request(port, 'GET', '/poll?after=2')).json.results.length === 1, 'poll returns only newer results');

    const s1 = await request(port, 'POST', '/snapshot?split=latih&label=OK');
    const s2 = await request(port, 'POST', '/snapshot?split=latih&label=OK');
    const s3 = await request(port, 'POST', '/snapshot?split=validasi&label=NG');
    assert(s1.json.path === path.join(tmp, 'latih', 'OK', 'OK_0001.jpg') && s2.json.path.endsWith('OK_0002.jpg'), 'snapshots are numbered per label');
    assert(s3.json.path === path.join(tmp, 'validasi', 'NG', 'NG_0001.jpg') && fs.readFileSync(s3.json.path).equals(jpeg), 'a snapshot is the latest frame');
    assert((await request(port, 'POST', '/snapshot?split=latih&label=../up')).status === 400, 'a label cannot leave the dataset folder');
    assert((await request(port, 'POST', '/snapshot?split=train&label=OK')).status === 400, 'split is latih or validasi');
    assert((await request(port, 'GET', '/health', { headers: { Origin: 'https://evil.example' } })).status === 403, 'other sites are refused');
    const pre = await request(port, 'OPTIONS', '/frame', { headers: { Origin: 'http://localhost:5173' } });
    assert(pre.status === 204 && pre.headers['access-control-allow-headers'].includes('X-Video-Time'), 'the page may send the frame headers');

    const only = createBridge({ resultsOnly: true, datasetDir: tmp });
    bridges.push(only.server);
    const port2 = await listenFree(only.server);
    assert((await request(port2, 'POST', '/frame', { body: jpeg })).status === 409, 'results-only takes no frames');
    assert((await request(port2, 'GET', '/stream')).status === 409, 'results-only serves no stream');
    const r2 = await request(port2, 'POST', '/result', { body: JSON.stringify(good) });
    assert(r2.status === 200 && r2.json.video_time === null, 'results-only stamps no video time');
    assert((await request(port2, 'GET', '/poll?after=0')).json.mode === 'results-only', 'the workspace learns the mode');
  } finally {
    for (const s of bridges) {
      s.close();
      s.closeAllConnections?.();
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('camera bridge check passed');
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
