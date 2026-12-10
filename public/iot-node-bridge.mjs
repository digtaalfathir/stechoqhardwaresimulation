#!/usr/bin/env node
/**
 * IoT Node bridge — the network half of the IoT Node simulator.
 *
 * A browser can open neither a raw TCP socket nor an MQTT connection, so the
 * workspace hands each message to this bridge, and the bridge delivers it the
 * way the node's ESP32 firmware does, as a CLIENT of your server:
 *
 *   tcp       connect host:port, send "<length>\n<json>", read one reply line
 *   httppost  raw HTTP/1.1 POST host:port{path}, body = json; the reply body is the ACK
 *   mqtt      client "iot-node-<boxID>": PUBLISH to {path}, ACK on iot/ack/<boxID>
 *   ws        ws://host:port{path}, send the json as text, ACK as text
 *
 * The ESP32 waits 3 s for the ACK. What came back goes to the workspace, which
 * decides with the firmware's own ACK parser. One file, Node built-ins only:
 *
 *   node iot-node-bridge.mjs                    HTTP for the workspace on 127.0.0.1:8202
 *   node iot-node-bridge.mjs --http-port 8302   or IOT_HTTP_PORT=8302
 *   node iot-node-bridge.mjs --allow-origin https://lab.example.com
 *   node iot-node-bridge.mjs --check            self-check, then exit
 *
 * It listens on 127.0.0.1 only and answers only pages from this site or
 * localhost, so another website cannot use it to reach your network.
 */
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const VERSION = '1';
const BODY_MAX = 64 * 1024;
const CONNECT_TIMEOUT_MS = 2000; // NM_TCP_CONNECT_TIMEOUT_MS
const MQTT_CONNECT_TIMEOUT_MS = 3000; // mqttClient.setSocketTimeout(3)
const MQTT_KEEPALIVE_S = 30;
const REPLY_MAX = 4096;
const INSTANCE_ID = randomUUID();

function arg(name) {
  const flag = `--${name}`;
  const at = process.argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  if (at < 0) return undefined;
  return process.argv[at].includes('=') ? process.argv[at].split('=').slice(1).join('=') : process.argv[at + 1];
}

const HTTP_PORT = Number(arg('http-port') ?? process.env.IOT_HTTP_PORT ?? 8202);
if (!Number.isInteger(HTTP_PORT) || HTTP_PORT < 0 || HTTP_PORT > 65535) {
  console.error(`--http-port must be a port number (got ${arg('http-port') ?? process.env.IOT_HTTP_PORT})`);
  process.exit(2);
}
const EXTRA_ORIGINS = process.argv.flatMap((a, i) =>
  a === '--allow-origin' ? [process.argv[i + 1]] : a.startsWith('--allow-origin=') ? [a.split('=').slice(1).join('=')] : [],
);

/** Pages allowed to drive the bridge: this site (and its previews), localhost, and any --allow-origin. */
export function originAllowed(origin) {
  if (!origin) return true; // curl, scripts — not a browser page
  if (EXTRA_ORIGINS.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
    return u.protocol === 'https:' && (u.hostname === 'stchardwaresimulation.pages.dev' || u.hostname.endsWith('.stchardwaresimulation.pages.dev'));
  } catch {
    return false;
  }
}

/** ESP32 parseAck: {"ack_seq":<n>,"status":"<up to 7 chars>" … — ack_seq first, no leading space; WS reads 15. */
export function parseAck(text, expectSeq, statusMax = 7) {
  const m = /^\{"ack_seq":\s*([+-]?\d+),"status":"([^"]+)/.exec(text);
  return !!m && Number(m[1]) >>> 0 === expectSeq && m[2].slice(0, statusMax) === 'ok';
}

const elapsed = (t0) => Math.round(performance.now() - t0);

/** A plain TCP connection with the firmware's 2 s connect timeout. */
function connect(host, port, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`connect to ${host}:${port} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`connect to ${host}:${port} failed: ${error.code ?? error.message}`));
    });
  });
}

// --- tcp: "<length>\n<json>", one reply line --------------------------------------------

async function sendTcp({ host, port }, json, ackTimeoutMs) {
  const t0 = performance.now();
  const body = Buffer.from(json, 'utf8');
  const wire = `${body.length}\n${json}`;
  let socket;
  try {
    socket = await connect(host, port);
  } catch (error) {
    return { written: false, responses: [], error: error.message, wire, elapsedMs: elapsed(t0) };
  }
  socket.write(`${body.length}\n`);
  socket.write(body);
  const line = await new Promise((resolve) => {
    let text = '';
    const done = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(text.trim() ? text : null), ackTimeoutMs);
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8');
      const nl = text.indexOf('\n');
      if (nl >= 0) done(text.slice(0, nl));
      else if (text.length > REPLY_MAX) done(null);
    });
    socket.on('close', () => done(text.trim() ? text : null));
    socket.on('error', () => done(null));
  });
  const reply = line?.trim();
  return { written: true, responses: reply ? [reply] : [], error: '', wire, elapsedMs: elapsed(t0) };
}

// --- httppost: written by hand, as the firmware's Client does -------------------------------

async function sendHttp({ host, port, path: urlPath }, json, ackTimeoutMs) {
  const t0 = performance.now();
  const body = Buffer.from(json, 'utf8');
  const head =
    `POST ${urlPath} HTTP/1.1\r\n` +
    `Host: ${host}\r\n` +
    `Content-Type: application/json\r\n` +
    `Connection: close\r\n` +
    `Content-Length: ${body.length}\r\n\r\n`;
  const wire = head + json;
  let socket;
  try {
    socket = await connect(host, port);
  } catch (error) {
    return { written: false, responses: [], error: error.message, wire, elapsedMs: elapsed(t0) };
  }
  socket.write(head);
  socket.write(body);
  const resp = await new Promise((resolve) => {
    let text = '';
    const done = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(text);
    };
    const timer = setTimeout(done, ackTimeoutMs);
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8');
      if (text.length > 64 * 1024) done();
    });
    socket.on('close', done);
    socket.on('error', done);
  });
  const at = resp.indexOf('\r\n\r\n');
  if (at < 0) {
    return { written: true, responses: [], error: resp ? 'reply has no HTTP body' : '', wire, elapsedMs: elapsed(t0) };
  }
  const status = resp.slice(0, resp.indexOf('\r\n'));
  const reply = resp.slice(at + 4).trim();
  return { written: true, responses: reply ? [reply] : [], error: '', wire: `${wire}\n\n--- ${status} ---`, elapsedMs: elapsed(t0) };
}

// --- mqtt: a small MQTT 3.1.1 client, one per server and box ---------------------------------

const mqttConnections = new Map();

const remainingLength = (n) => {
  const out = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
};
const mqttPacket = (type, flags, body) => Buffer.concat([Buffer.from([(type << 4) | flags]), remainingLength(body.length), body]);
const mqttString = (text) => {
  const bytes = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(bytes.length);
  return Buffer.concat([head, bytes]);
};

/** Splits a byte stream into MQTT packets: next() resolves with { type, flags, body }. */
function mqttReader(socket, onPacket) {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 2) return;
      let length = 0;
      let multiplier = 1;
      let i = 1;
      let byte;
      do {
        if (i >= pending.length) return;
        byte = pending[i++];
        length += (byte & 0x7f) * multiplier;
        multiplier *= 128;
      } while (byte & 0x80 && i <= 4);
      if (pending.length < i + length) return;
      const head = pending[0];
      const body = pending.subarray(i, i + length);
      pending = pending.subarray(i + length);
      onPacket({ type: head >> 4, flags: head & 15, body });
    }
  });
}

async function mqttConnection(host, port, boxID) {
  const key = `${host}:${port}:${boxID}`;
  const existing = mqttConnections.get(key);
  if (existing && !existing.socket.destroyed && existing.ready) return existing;
  existing?.socket.destroy();

  const socket = await connect(host, port, MQTT_CONNECT_TIMEOUT_MS);
  const conn = { key, socket, ready: false, ackTopic: `iot/ack/${boxID}`, listeners: new Set(), ping: null };
  mqttConnections.set(key, conn);
  const clientId = `iot-node-${boxID}`;
  const connected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no CONNACK within 3 s')), MQTT_CONNECT_TIMEOUT_MS);
    mqttReader(socket, ({ type, flags, body }) => {
      if (type === 2) {
        clearTimeout(timer);
        if (body[1] !== 0) return reject(new Error(`broker refused the connection (CONNACK code ${body[1]})`));
        socket.write(mqttPacket(8, 2, Buffer.concat([Buffer.from([0, 1]), mqttString(conn.ackTopic), Buffer.from([0])])));
        conn.ready = true;
        resolve(conn);
      } else if (type === 3) {
        const topicLength = body.readUInt16BE(0);
        const topic = body.subarray(2, 2 + topicLength).toString('utf8');
        const qos = (flags >> 1) & 3;
        const payload = body.subarray(2 + topicLength + (qos > 0 ? 2 : 0)).toString('utf8');
        if (qos === 1) socket.write(Buffer.from([0x40, 2, body[2 + topicLength], body[3 + topicLength]]));
        for (const listener of conn.listeners) listener(topic, payload);
      }
    });
  });
  socket.on('close', () => {
    clearInterval(conn.ping);
    conn.ready = false;
    if (mqttConnections.get(key) === conn) mqttConnections.delete(key);
  });
  socket.on('error', () => {});
  socket.write(
    mqttPacket(1, 0, Buffer.concat([mqttString('MQTT'), Buffer.from([4, 0x02, 0, MQTT_KEEPALIVE_S]), mqttString(clientId)])),
  );
  try {
    await connected;
  } catch (error) {
    socket.destroy();
    throw error;
  }
  conn.ping = setInterval(() => socket.write(Buffer.from([0xc0, 0])), (MQTT_KEEPALIVE_S - 5) * 1000);
  conn.ping.unref();
  return conn;
}

async function sendMqtt({ host, port, path: topic }, json, ackTimeoutMs, boxID, seq) {
  const t0 = performance.now();
  const wire = `PUBLISH ${topic} (QoS 0) as iot-node-${boxID}\n${json}\n\nwaiting on iot/ack/${boxID}`;
  let conn;
  try {
    conn = await mqttConnection(host, port, boxID);
  } catch (error) {
    return { written: false, responses: [], error: `MQTT: ${error.message}`, wire, elapsedMs: elapsed(t0) };
  }
  const responses = [];
  const result = new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      conn.listeners.delete(listener);
      resolve();
    };
    const listener = (t, payload) => {
      if (t !== conn.ackTopic) return;
      responses.push(payload);
      if (parseAck(payload, seq)) done();
    };
    conn.listeners.add(listener);
    const timer = setTimeout(done, ackTimeoutMs);
  });
  conn.socket.write(mqttPacket(3, 0, Buffer.concat([mqttString(topic), Buffer.from(json, 'utf8')])));
  await result;
  return { written: true, responses, error: '', wire, elapsedMs: elapsed(t0) };
}

// --- ws: a small RFC 6455 client, one per URL ----------------------------------------------

const wsConnections = new Map();
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** A client frame: FIN, masked, as RFC 6455 requires of clients. */
function wsFrame(opcode, payload) {
  const data = Buffer.from(payload);
  const mask = randomBytes(4);
  const head =
    data.length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | data.length])
      : data.length < 65536
        ? Buffer.from([0x80 | opcode, 0x80 | 126, data.length >> 8, data.length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(data.length)); return b; })()]);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, masked]);
}

async function wsConnection(host, port, urlPath) {
  const key = `${host}:${port}${urlPath}`;
  const existing = wsConnections.get(key);
  if (existing && !existing.socket.destroyed && existing.open) return existing;
  existing?.socket.destroy();

  const socket = await connect(host, port);
  const conn = { key, socket, open: false, listeners: new Set() };
  wsConnections.set(key, conn);
  const nonce = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(nonce + WS_GUID).digest('base64');
  socket.write(
    `GET ${urlPath} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${nonce}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  let buffer = Buffer.alloc(0);
  let fragments = [];
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no WebSocket handshake within 3 s')), 3000);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!conn.open) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 4);
        clearTimeout(timer);
        if (!/^HTTP\/1\.1 101/.test(head)) return reject(new Error(`server refused the upgrade: ${head.split('\r\n')[0]}`));
        if (!new RegExp(`sec-websocket-accept:\\s*${accept.replace(/[+/=]/g, '\\$&')}`, 'i').test(head)) {
          return reject(new Error('bad Sec-WebSocket-Accept'));
        }
        conn.open = true;
        resolve(conn);
      }
      // Frames from the server are not masked.
      for (;;) {
        if (buffer.length < 2) return;
        const fin = (buffer[0] & 0x80) !== 0;
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let at = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          at = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          at = 10;
        }
        if (buffer.length < at + length) return;
        const data = buffer.subarray(at, at + length);
        buffer = buffer.subarray(at + length);
        if (opcode === 0x9) socket.write(wsFrame(0xa, data));
        else if (opcode === 0x8) socket.end(wsFrame(0x8, Buffer.alloc(0)));
        else if (opcode === 0x1 || opcode === 0x0) {
          fragments.push(data);
          if (fin) {
            const text = Buffer.concat(fragments).toString('utf8');
            fragments = [];
            for (const listener of conn.listeners) listener(text);
          }
        }
      }
    });
  });
  socket.on('close', () => {
    conn.open = false;
    if (wsConnections.get(key) === conn) wsConnections.delete(key);
  });
  socket.on('error', () => {});
  try {
    return await opened;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function sendWs({ host, port, path: urlPath }, json, ackTimeoutMs, seq) {
  const t0 = performance.now();
  const wire = `ws://${host}:${port}${urlPath}\nTEXT ${json}`;
  let conn;
  try {
    conn = await wsConnection(host, port, urlPath);
  } catch (error) {
    return { written: false, responses: [], error: `WebSocket: ${error.message}`, wire, elapsedMs: elapsed(t0) };
  }
  const responses = [];
  const result = new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      conn.listeners.delete(listener);
      resolve();
    };
    const listener = (text) => {
      if (responses.length < 20) responses.push(text.slice(0, REPLY_MAX));
      if (parseAck(text, seq, 15)) done();
    };
    conn.listeners.add(listener);
    const timer = setTimeout(done, ackTimeoutMs);
  });
  conn.socket.write(wsFrame(0x1, json));
  await result;
  return { written: true, responses, error: '', wire, elapsedMs: elapsed(t0) };
}

// --- dispatch ------------------------------------------------------------------------------------

/** One delivery attempt, as sendByTransport would make it. */
export async function deliver(req) {
  const type = String(req?.transport?.type ?? '').toLowerCase();
  const host = String(req?.transport?.host ?? '');
  const port = Number(req?.transport?.port);
  const urlPath = String(req?.transport?.path ?? '/') || '/';
  const json = String(req?.json ?? '');
  const seq = Number(req?.seq) >>> 0;
  const boxID = Number(req?.boxID) & 0xffff;
  const ackTimeoutMs = Math.min(30_000, Math.max(100, Number(req?.ackTimeoutMs) || 3000));
  const fail = (error) => ({ written: false, responses: [], error, wire: '', elapsedMs: 0 });
  if (!host) return fail('transport.host is empty: the node has nowhere to send');
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(`transport.port ${req?.transport?.port} is not a port`);
  if (!json) return fail('no payload');
  const target = { host, port, path: urlPath };
  if (type === 'tcp') return sendTcp(target, json, ackTimeoutMs);
  if (type === 'httppost') return sendHttp(target, json, ackTimeoutMs);
  if (type === 'mqtt') return sendMqtt(target, json, ackTimeoutMs, boxID, seq);
  if (type === 'ws') return sendWs(target, json, ackTimeoutMs, seq);
  return fail(`unknown transport "${type}"`);
}

// --- HTTP for the workspace ---------------------------------------------------------------------

function reply(req, res, status, value) {
  const origin = req.headers.origin;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (origin && originAllowed(origin)) {
    Object.assign(headers, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
      Vary: 'Origin',
    });
  }
  res.writeHead(status, headers);
  res.end(value === undefined ? '' : JSON.stringify(value));
}

let lastRequest = 0;

const server = http.createServer((req, res) => {
  if (!originAllowed(req.headers.origin)) return reply(req, res, 403, { error: `origin ${req.headers.origin} is not allowed — start the bridge with --allow-origin ${req.headers.origin}` });
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  if (req.method === 'OPTIONS') return reply(req, res, 204);
  if (req.method === 'GET' && url.pathname === '/health') {
    return reply(req, res, 200, {
      ok: true,
      instanceId: INSTANCE_ID,
      version: VERSION,
      connections: { mqtt: [...mqttConnections.keys()], ws: [...wsConnections.keys()] },
    });
  }
  if (req.method !== 'POST' || url.pathname !== '/send') return reply(req, res, 404, { error: 'not found' });
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > BODY_MAX) req.destroy();
  });
  req.on('end', async () => {
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return reply(req, res, 400, { error: 'body is not JSON' });
    }
    lastRequest = Date.now();
    const result = await deliver(data);
    const ok = result.responses.some((r) => parseAck(r, Number(data.seq) >>> 0, data.transport?.type === 'ws' ? 15 : 7));
    console.log(
      `${new Date().toISOString().slice(11, 19)}  seq ${data.seq}  ${data.transport?.type} ${data.transport?.host}:${data.transport?.port}  ` +
        (ok ? 'ACK' : result.error || (result.responses.length ? 'reply is not an ACK' : 'no ACK')),
    );
    reply(req, res, 200, result);
  });
});

async function start() {
  await new Promise((resolve, reject) => {
    server.once('error', (error) =>
      reject(new Error(error.code === 'EADDRINUSE' ? `Port ${HTTP_PORT} is in use — the IoT Node bridge is probably already running.` : error.message)),
    );
    server.listen(HTTP_PORT, HOST, resolve);
  });
  console.log(`IoT Node bridge ready — open the IoT Node workspace (http://${HOST}:${server.address().port})`);
  console.log('It sends as the node’s ESP32 would: tcp, httppost, mqtt (ACK on iot/ack/<boxID>) and ws, ACK wait 3 s.');
  console.log(`Practice server for MQTT: MQTT_ACK_TOPIC_PREFIX=iot/ack/{deviceId} npm start   (transport.path = iot/<boxID>/data)`);
  void lastRequest;
}

function closeAll() {
  for (const c of mqttConnections.values()) c.socket.destroy();
  for (const c of wsConnections.values()) c.socket.destroy();
  server.close();
}

// --- self-check: a fake server for each transport -------------------------------------------------

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

const listenFree = (srv) => new Promise((resolve) => srv.listen(0, HOST, () => resolve(srv.address().port)));
const ackFor = (json) => JSON.stringify({ ack_seq: JSON.parse(json).seq, status: 'ok', duplicate: false });

async function check() {
  assert(parseAck('{"ack_seq":5,"status":"ok","duplicate":false}', 5) && !parseAck('{ "ack_seq":5,"status":"ok"}', 5), 'parseAck matches the firmware');
  assert(originAllowed(undefined) && originAllowed('http://localhost:5173') && originAllowed('https://stchardwaresimulation.pages.dev'), 'own pages are allowed');
  assert(originAllowed('https://abc123.stchardwaresimulation.pages.dev') && !originAllowed('https://evil.example') && !originAllowed('http://stchardwaresimulation.pages.dev.evil.example'), 'other sites are refused');

  const json = '{"timestamp":"2026-12-10T08:15:30Z","env":{"temp":29.5,"hum":61.2},"dig_in":[1,0,0,0,0,0,0,0,0,0,0],"an_in":[0,0,0,0],"q":[1,0,0,0],"seq":1024}';
  const servers = [];
  try {
    // TCP: "<length>\n<json>", reply one line.
    let tcpFrameSeen = '';
    const tcp = net.createServer((s) => {
      let b = '';
      s.on('data', (c) => {
        b += c;
        const nl = b.indexOf('\n');
        if (nl >= 0 && b.length - nl - 1 >= Number(b.slice(0, nl))) {
          tcpFrameSeen = b;
          s.end(`${ackFor(b.slice(nl + 1))}\n`);
        }
      });
    });
    servers.push(tcp);
    const tcpPort = await listenFree(tcp);
    const r1 = await deliver({ transport: { type: 'tcp', host: HOST, port: tcpPort }, json, seq: 1024, boxID: 1, ackTimeoutMs: 1000 });
    assert(tcpFrameSeen === `${json.length}\n${json}`, 'TCP frame is "<length>\\n<json>"');
    assert(r1.written && parseAck(r1.responses[0], 1024), `TCP ACK comes back (${JSON.stringify(r1)})`);

    // A silent TCP server: written, no ACK, after the timeout.
    const silent = net.createServer(() => {});
    servers.push(silent);
    const silentPort = await listenFree(silent);
    const r2 = await deliver({ transport: { type: 'tcp', host: HOST, port: silentPort }, json, seq: 1024, boxID: 1, ackTimeoutMs: 200 });
    assert(r2.written && r2.responses.length === 0 && r2.elapsedMs >= 190, 'a silent server times out with nothing to parse');

    // Nothing listening: refused, not written.
    const r3 = await deliver({ transport: { type: 'tcp', host: HOST, port: silentPort + 1 === tcpPort ? silentPort + 2 : silentPort + 1 }, json, seq: 1, boxID: 1, ackTimeoutMs: 200 });
    assert(!r3.written && /failed|timed out/.test(r3.error), `a refused connection is reported (${r3.error})`);

    // HTTP POST, written by hand.
    let httpSeen = null;
    const web = http.createServer((q, s) => {
      let b = '';
      q.on('data', (c) => (b += c));
      q.on('end', () => {
        httpSeen = { method: q.method, url: q.url, type: q.headers['content-type'], host: q.headers.host, body: b };
        s.end(ackFor(b));
      });
    });
    servers.push(web);
    const webPort = await listenFree(web);
    const r4 = await deliver({ transport: { type: 'httppost', host: HOST, port: webPort, path: '/wsiot' }, json, seq: 1024, boxID: 1, ackTimeoutMs: 1000 });
    assert(httpSeen?.method === 'POST' && httpSeen.url === '/wsiot' && httpSeen.type === 'application/json' && httpSeen.host === HOST && httpSeen.body === json, 'HTTP POST is the firmware request');
    assert(parseAck(r4.responses[0], 1024), 'HTTP ACK is the reply body');

    // MQTT: a tiny broker that ACKs on iot/ack/<id> like the practice server set to the firmware's topic.
    let mqttSeen = null;
    const broker = net.createServer((s) => {
      mqttReader(s, ({ type, body }) => {
        if (type === 1) {
          const id = body.subarray(12, 12 + body.readUInt16BE(10)).toString();
          mqttSeen = { clientId: id };
          s.write(Buffer.from([0x20, 2, 0, 0]));
        } else if (type === 8) {
          mqttSeen.sub = body.subarray(4, 4 + body.readUInt16BE(2)).toString();
          s.write(Buffer.from([0x90, 3, body[0], body[1], 0]));
        } else if (type === 3) {
          const tl = body.readUInt16BE(0);
          mqttSeen.topic = body.subarray(2, 2 + tl).toString();
          const payload = body.subarray(2 + tl).toString();
          s.write(mqttPacket(3, 0, Buffer.concat([mqttString('iot/ack/1'), Buffer.from('{"ack_seq":9,"status":"ok"}')])));
          s.write(mqttPacket(3, 0, Buffer.concat([mqttString('iot/ack/1'), Buffer.from(ackFor(payload))])));
        }
      });
    });
    servers.push(broker);
    const brokerPort = await listenFree(broker);
    const r5 = await deliver({ transport: { type: 'mqtt', host: HOST, port: brokerPort, path: 'iot/1/data' }, json, seq: 1024, boxID: 1, ackTimeoutMs: 1000 });
    assert(mqttSeen?.clientId === 'iot-node-1' && mqttSeen.sub === 'iot/ack/1' && mqttSeen.topic === 'iot/1/data', `MQTT client, subscription and topic follow the firmware (${JSON.stringify(mqttSeen)})`);
    assert(r5.responses.length === 2 && parseAck(r5.responses[1], 1024), 'an ACK for another seq is skipped, the right one ends the wait');

    // WebSocket: handshake, a masked text frame, the ACK as text.
    let wsSeen = '';
    const wsServer = http.createServer();
    wsServer.on('upgrade', (q, s) => {
      const accept = createHash('sha1').update(q.headers['sec-websocket-key'] + WS_GUID).digest('base64');
      s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      s.on('data', (frame) => {
        const masked = (frame[1] & 0x80) !== 0;
        let len = frame[1] & 0x7f;
        let at = 2;
        if (len === 126) {
          len = frame.readUInt16BE(2);
          at = 4;
        }
        const mask = frame.subarray(at, at + 4);
        const data = Buffer.from(frame.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i & 3]);
        wsSeen = masked ? Buffer.from(data).toString() : 'UNMASKED';
        const ack = Buffer.from(ackFor(wsSeen));
        s.write(Buffer.concat([Buffer.from([0x81, ack.length]), ack]));
      });
    });
    servers.push(wsServer);
    const wsPort = await listenFree(wsServer);
    const r6 = await deliver({ transport: { type: 'ws', host: HOST, port: wsPort, path: '/wsiot' }, json, seq: 1024, boxID: 1, ackTimeoutMs: 1000 });
    assert(wsSeen === json, 'the WebSocket text frame is masked and carries the json');
    assert(parseAck(r6.responses[0], 1024, 15), 'WebSocket ACK comes back');

    const r7 = await deliver({ transport: { type: 'tcp', host: '', port: 1 }, json, seq: 1, boxID: 1 });
    assert(!r7.written && /host is empty/.test(r7.error), 'an empty host is refused before any socket');
  } finally {
    for (const c of mqttConnections.values()) c.socket.destroy();
    for (const c of wsConnections.values()) c.socket.destroy();
    // Don't wait for close(): a test server whose peer was destroyed may never report it.
    for (const s of servers) {
      s.close();
      s.closeAllConnections?.();
    }
  }
  console.log('iot-node bridge check passed');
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
  process.on('SIGINT', () => (closeAll(), process.exit(0)));
  process.on('SIGTERM', () => (closeAll(), process.exit(0)));
}
