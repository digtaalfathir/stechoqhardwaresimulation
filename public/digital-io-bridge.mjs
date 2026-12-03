#!/usr/bin/env node
/**
 * Local Digital I/O bridge.
 *
 * One shared I/O image is exposed through REST, Modbus TCP and an embedded
 * MQTT broker. All listeners bind to loopback by default.
 */
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Aedes } from 'aedes';

const HOST = process.env.DIO_HOST || '127.0.0.1';
const HTTP_PORT = Number(process.env.DIO_HTTP_PORT || 8202);
const MODBUS_PORT = Number(process.env.DIO_MODBUS_PORT || 1502);
const MQTT_PORT = Number(process.env.DIO_MQTT_PORT || 1883);
const BODY_MAX = 64 * 1024;
const LOG_MAX = 300;
const DEVICE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const INSTANCE_ID = randomUUID();

let broker = null;
let mqttServer = null;
const modbusClients = new Set();
const mqttClients = new Set();
const mqttSockets = new Set();
const events = [];
let seq = 0;
let deviceId = 'DIO-01';
let mqttTopic = 'stechoq/dio/DIO-01';
let channelCount = 8;
let inputs = Array(channelCount).fill(false);
let outputs = Array(channelCount).fill(false);

const topicRoot = () => mqttTopic;
const channelName = (kind, index) => `${kind}${String(index + 1).padStart(2, '0')}`;
const hex = (buffer) => buffer.toString('hex').toUpperCase().replace(/(..)(?!$)/g, '$1 ');

function snapshot(since = 0) {
  return {
    instanceId: INSTANCE_ID,
    deviceId,
    channels: channelCount,
    inputs: [...inputs],
    outputs: [...outputs],
    seq,
    events: events.filter((event) => event.seq > since),
    endpoints: {
      rest: `http://${HOST}:${HTTP_PORT}/api/io`,
      modbusTcp: `${HOST}:${MODBUS_PORT}`,
      unitId: 1,
      mqtt: `${HOST}:${MQTT_PORT}`,
      topics: {
        state: `${topicRoot()}/state`,
        events: `${topicRoot()}/events`,
        setInputs: `${topicRoot()}/inputs/set`,
        setOutputs: `${topicRoot()}/outputs/set`,
      },
    },
    clients: { modbus: modbusClients.size, mqtt: mqttClients.size },
  };
}

function record(event) {
  const entry = { seq: ++seq, at: new Date().toISOString(), ...event };
  events.push(entry);
  if (events.length > LOG_MAX) events.shift();
  return entry;
}

function publish(topic, value, retain = false) {
  if (!broker) return;
  broker.publish(
    { topic, payload: Buffer.from(JSON.stringify(value)), qos: 0, retain },
    (error) => {
      if (error) console.error(`MQTT publish failed for ${topic}: ${error.message}`);
    },
  );
}

function publishState(event) {
  const state = { device_id: deviceId, channels: channelCount, inputs: [...inputs], outputs: [...outputs] };
  if (event) publish(`${topicRoot()}/events`, event);
  publish(`${topicRoot()}/state`, state, true);
}

function parseChannel(text) {
  const match = /^(DI|DO)(\d{1,2})$/i.exec(String(text ?? ''));
  if (!match) return null;
  const kind = match[1].toUpperCase();
  const index = Number(match[2]) - 1;
  if (index < 0 || index >= channelCount) return null;
  return { kind, index, name: channelName(kind, index) };
}

function parseLevel(value) {
  if (value === true || value === 1 || value === '1' || String(value).toUpperCase() === 'ON') return true;
  if (value === false || value === 0 || value === '0' || String(value).toUpperCase() === 'OFF') return false;
  return null;
}

function setChannel(text, value, source, transport) {
  const channel = parseChannel(text);
  const level = parseLevel(value);
  if (!channel || level === null) return { error: 'channel must be a configured DI/DO and value must be 0, 1, ON, or OFF' };
  const list = channel.kind === 'DI' ? inputs : outputs;
  const from = list[channel.index];
  if (from === level) return { changed: false, channel: channel.name, value: level ? 1 : 0 };

  list[channel.index] = level;
  const event = record({
    source,
    protocol: transport,
    op: 'change',
    channel: channel.name,
    value: level ? 1 : 0,
    summary: `${channel.name} ${from ? 'ON' : 'OFF'} → ${level ? 'ON' : 'OFF'}`,
    payload: {
      device_id: deviceId,
      channel: channel.name,
      direction: channel.kind === 'DI' ? 'input' : 'output',
      from: from ? 'ON' : 'OFF',
      to: level ? 'ON' : 'OFF',
      value: level ? 1 : 0,
    },
    frame: transport === 'REST' ? {
      protocol: 'REST',
      direction: 'inbound',
      summary: `REST set ${channel.name}`,
      detail: `POST /api/io/inputs or /api/io/outputs\n${JSON.stringify({ channel: channel.name, value: level ? 1 : 0 }, null, 2)}`,
      live: true,
    } : undefined,
  });
  publishState(event);
  return { changed: true, channel: channel.name, value: level ? 1 : 0, event };
}

function updateConfig(body) {
  const nextDeviceId = body.deviceId === undefined ? deviceId : body.deviceId;
  const nextMqttTopic = body.mqttTopic === undefined ? mqttTopic : body.mqttTopic;
  const nextChannelCount = body.channels === undefined ? channelCount : Number(body.channels);
  if (typeof nextDeviceId !== 'string' || !DEVICE_ID_RE.test(nextDeviceId)) {
    return { error: 'deviceId must be 1–64 letters, digits, dots, underscores, or hyphens' };
  }
  if (
    typeof nextMqttTopic !== 'string' ||
    nextMqttTopic.length > 128 ||
    !/^[a-zA-Z0-9._/-]+$/.test(nextMqttTopic) ||
    nextMqttTopic.startsWith('/') ||
    nextMqttTopic.endsWith('/') ||
    nextMqttTopic.includes('//')
  ) {
    return { error: 'mqttTopic must be a non-empty topic prefix without wildcards or repeated slashes' };
  }
  if (!Number.isInteger(nextChannelCount) || nextChannelCount < 1 || nextChannelCount > 16) {
    return { error: 'channels must be an integer from 1 to 16' };
  }

  deviceId = nextDeviceId;
  mqttTopic = nextMqttTopic;
  if (nextChannelCount !== channelCount) {
    channelCount = nextChannelCount;
    inputs = Array.from({ length: nextChannelCount }, (_, i) => inputs[i] ?? false);
    outputs = Array.from({ length: nextChannelCount }, (_, i) => outputs[i] ?? false);
  }
  const event = record({ source: 'workspace', protocol: 'REST', op: 'config', summary: `Configured ${deviceId}: ${channelCount} DI / ${channelCount} DO` });
  publishState(event);
  return { state: snapshot() };
}

function applyRestEvent(body, source) {
  const updates = [];
  const addUpdate = (channelText, value) => {
    const channel = parseChannel(channelText);
    const level = parseLevel(value);
    if (!channel || level === null) return false;
    updates.push({ channel: channel.name, value: level });
    return true;
  };
  if (body.channel !== undefined) {
    if (!addUpdate(body.channel, body.value)) return { error: 'channel/value is invalid' };
  }
  if (body.changed !== undefined) {
    if (!Array.isArray(body.changed)) return { error: 'changed must be an array' };
    for (const item of body.changed) {
      if (!item || typeof item !== 'object' || !addUpdate(item.channel, item.to)) {
        return { error: 'each changed item must contain a valid channel and to value' };
      }
    }
  }
  for (const kind of ['inputs', 'outputs']) {
    const word = body[kind];
    if (word === undefined) continue;
    if (typeof word !== 'string' || !/^0x[0-9a-f]{1,4}$/i.test(word)) {
      return { error: `${kind} must be a hexadecimal word such as 0x0001` };
    }
    const bits = Number.parseInt(word.slice(2), 16);
    const prefix = kind === 'inputs' ? 'DI' : 'DO';
    for (let i = 0; i < channelCount; i++) {
      updates.push({ channel: channelName(prefix, i), value: ((bits >> i) & 1) === 1 });
    }
  }
  const changed = updates.flatMap(({ channel, value }) => {
    const result = setChannel(channel, value, source, 'REST');
    return result.changed ? [result.event] : [];
  });
  if (!changed.length) {
    const event = record({ source, protocol: 'REST', op: 'event', summary: 'REST event received', payload: body });
    publishState(event);
  }
  return { changed: changed.length };
}

function responseFrame(request, pdu) {
  const response = Buffer.alloc(7 + pdu.length);
  request.copy(response, 0, 0, 4);
  response.writeUInt16BE(pdu.length + 1, 4);
  response[6] = request[6];
  Buffer.from(pdu).copy(response, 7);
  return response;
}

function exceptionPdu(functionCode, code) {
  return Buffer.from([functionCode | 0x80, code]);
}

function modbusRequest(request) {
  if (request.length < 8 || request.readUInt16BE(2) !== 0 || request[6] !== 1) {
    return responseFrame(request, exceptionPdu(request[7] ?? 0, 0x03));
  }
  const pdu = request.subarray(7);
  const fc = pdu[0];
  const exception = (code) => responseFrame(request, exceptionPdu(fc, code));
  const readBits = (list) => {
    if (pdu.length !== 5) return exception(0x03);
    const start = pdu.readUInt16BE(1);
    const count = pdu.readUInt16BE(3);
    if (count < 1 || count > 2000) return exception(0x03);
    if (start + count > channelCount) return exception(0x02);
    const bytes = Buffer.alloc(Math.ceil(count / 8));
    for (let i = 0; i < count; i++) if (list[start + i]) bytes[i >> 3] |= 1 << (i & 7);
    return responseFrame(request, Buffer.concat([Buffer.from([fc, bytes.length]), bytes]));
  };
  const setCoil = (index, value) => {
    const result = setChannel(channelName('DO', index), value, 'modbus', 'Modbus TCP');
    return result.error ? result : null;
  };

  if (fc === 0x01) return readBits(outputs);
  if (fc === 0x02) return readBits(inputs);
  if (fc === 0x05) {
    if (pdu.length !== 5) return exception(0x03);
    const address = pdu.readUInt16BE(1);
    const raw = pdu.readUInt16BE(3);
    if (address >= channelCount) return exception(0x02);
    if (raw !== 0xff00 && raw !== 0x0000) return exception(0x03);
    setCoil(address, raw === 0xff00);
    return responseFrame(request, pdu);
  }
  if (fc === 0x0f) {
    if (pdu.length < 6) return exception(0x03);
    const start = pdu.readUInt16BE(1);
    const count = pdu.readUInt16BE(3);
    const byteCount = pdu[5];
    if (count < 1 || count > 1968 || byteCount !== Math.ceil(count / 8) || pdu.length !== 6 + byteCount) {
      return exception(0x03);
    }
    if (start + count > channelCount) return exception(0x02);
    for (let i = 0; i < count; i++) setCoil(start + i, (pdu[6 + (i >> 3)] & (1 << (i & 7))) !== 0);
    return responseFrame(request, pdu.subarray(0, 5));
  }
  return exception(0x01);
}

function handleModbusFrame(request, client) {
  const response = modbusRequest(request);
  const pdu = request.subarray(7);
  const exception = response.length > 7 && (response[7] & 0x80) !== 0;
  const event = record({
    source: 'modbus',
    protocol: 'Modbus TCP',
    op: exception ? 'exception' : 'request',
    summary: `${client} FC${String(pdu[0]).padStart(2, '0')} ${exception ? 'exception' : 'request'}`,
    payload: { client, function_code: pdu[0], exception: exception ? response[8] : undefined },
    frame: {
      protocol: 'Modbus TCP',
      direction: 'inbound',
      summary: `${client} → ${HOST}:${MODBUS_PORT}`,
      detail: `RX ${hex(request)}\nTX ${hex(response)}`,
      live: true,
    },
  });
  publishState(event);
  return response;
}

const modbusServer = net.createServer((socket) => {
  const client = `${socket.remoteAddress ?? 'local'}:${socket.remotePort ?? 0}`;
  modbusClients.add(socket);
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 7) {
      const length = pending.readUInt16BE(4);
      if (length < 2 || length > 254) {
        socket.destroy(new Error('Invalid Modbus TCP MBAP length'));
        return;
      }
      const total = 6 + length;
      if (pending.length < total) return;
      const request = pending.subarray(0, total);
      pending = pending.subarray(total);
      socket.write(handleModbusFrame(request, client));
    }
  });
  socket.on('close', () => modbusClients.delete(socket));
  socket.on('error', (error) => console.error(`Modbus client ${client}: ${error.message}`));
});

function setFromMqtt(topic, payload) {
  const root = topicRoot();
  const kind = topic === `${root}/inputs/set` ? 'DI' : topic === `${root}/outputs/set` ? 'DO' : null;
  if (!kind) return;
  let body;
  try {
    body = JSON.parse(payload.toString('utf8'));
  } catch {
    record({ source: 'mqtt', protocol: 'MQTT', op: 'invalid', summary: `Invalid JSON on ${topic}` });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    record({ source: 'mqtt', protocol: 'MQTT', op: 'invalid', summary: `Command on ${topic} must be a JSON object` });
    return;
  }
  const channel = parseChannel(body.channel);
  if (!channel || channel.kind !== kind || parseLevel(body.value) === null) {
    record({ source: 'mqtt', protocol: 'MQTT', op: 'invalid', summary: `Invalid ${kind} command on ${topic}`, payload: body });
    return;
  }
  setChannel(channel.name, body.value, 'mqtt', 'MQTT');
}

function registerBrokerEvents() {
  broker.on('clientReady', (client) => mqttClients.add(client));
  broker.on('clientDisconnect', (client) => mqttClients.delete(client));
  broker.on('publish', (packet, client) => {
    if (!client) return;
    setFromMqtt(packet.topic, packet.payload);
    const topic = packet.topic;
    if (topic === `${topicRoot()}/inputs/set` || topic === `${topicRoot()}/outputs/set`) {
      record({
        source: 'mqtt',
        protocol: 'MQTT',
        op: 'publish',
        summary: `PUBLISH ${topic}`,
        payload: packet.payload.toString('utf8').slice(0, 1000),
        frame: { protocol: 'MQTT', direction: 'inbound', summary: `PUBLISH ${topic}`, detail: packet.payload.toString('utf8'), live: true },
      });
    }
  });
}

function jsonResponse(res, status, value) {
  res.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(value === undefined ? '' : JSON.stringify(value));
}

const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${HTTP_PORT}`);
  if (req.method === 'OPTIONS') return jsonResponse(res, 204);
  if (req.method === 'GET' && url.pathname === '/health') return jsonResponse(res, 200, { ok: true, ...snapshot() });
  if (req.method === 'GET' && url.pathname === '/api/io/state') {
    return jsonResponse(res, 200, snapshot(Number(url.searchParams.get('since')) || 0));
  }
  if (req.method !== 'POST') return jsonResponse(res, 404, { error: 'not found' });

  let body = '';
  let tooLarge = false;
  req.on('data', (chunk) => {
    if (tooLarge) return;
    body += chunk;
    if (Buffer.byteLength(body) > BODY_MAX) {
      tooLarge = true;
      jsonResponse(res, 413, { error: 'request body is too large' });
      req.resume();
    }
  });
  req.on('end', () => {
    if (tooLarge) return;
    let data;
    try {
      data = JSON.parse(body || '{}');
    } catch {
      return jsonResponse(res, 400, { error: 'body is not valid JSON' });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return jsonResponse(res, 400, { error: 'body must be a JSON object' });
    }

    if (url.pathname === '/api/io/config') {
      const result = updateConfig(data);
      return jsonResponse(res, result.error ? 400 : 200, result);
    }
    if (url.pathname === '/api/io/events') {
      const source = url.searchParams.get('source') === 'workspace' ? 'workspace' : 'rest';
      const result = applyRestEvent(data, source);
      return jsonResponse(res, result.error ? 400 : 200, result.error ? result : { ok: true, ...snapshot() });
    }
    if (url.pathname === '/api/io/channel' || url.pathname === '/api/io/inputs' || url.pathname === '/api/io/outputs') {
      const inferredKind = url.pathname.endsWith('/inputs') ? 'DI' : url.pathname.endsWith('/outputs') ? 'DO' : null;
      let channel = data.channel;
      if (inferredKind) {
        const match = /^(DI|DO)?(\d{1,2})$/i.exec(String(data.channel ?? ''));
        if (!match || (match[1] && match[1].toUpperCase() !== inferredKind)) {
          return jsonResponse(res, 400, { error: `channel must be ${inferredKind} followed by its channel number` });
        }
        channel = `${inferredKind}${match[2].padStart(2, '0')}`;
      }
      const source = inferredKind ? 'rest' : 'workspace';
      const result = setChannel(channel, data.value, source, 'REST');
      return jsonResponse(res, result.error ? 400 : 200, result.error ? result : { ok: true, ...snapshot() });
    }
    return jsonResponse(res, 404, { error: 'not found' });
  });
});

function listen(server, port, name) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(new Error(`${name} could not listen on ${HOST}:${port}: ${error.message}`));
    server.once('error', onError);
    server.listen(port, HOST, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

async function close() {
  for (const socket of modbusClients) socket.destroy();
  for (const socket of mqttSockets) socket.destroy();
  await Promise.all([httpServer, modbusServer, mqttServer].filter(Boolean).map((server) =>
    new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(resolve);
    }),
  ));
  if (broker) await broker.close();
}

async function start() {
  try {
    broker = await Aedes.createBroker({ maxSubscriptions: 32, maxInflightInbound: 100 });
    registerBrokerEvents();
    mqttServer = net.createServer((socket) => {
      mqttSockets.add(socket);
      socket.on('close', () => mqttSockets.delete(socket));
      broker.handle(socket);
    });
    await listen(httpServer, HTTP_PORT, 'REST');
    await listen(modbusServer, MODBUS_PORT, 'Modbus TCP');
    await listen(mqttServer, MQTT_PORT, 'MQTT');
  } catch (error) {
    await close();
    throw error;
  }
  console.log(`Digital I/O bridge ready on ${HOST}`);
  console.log(`REST       http://${HOST}:${HTTP_PORT}/api/io/state`);
  console.log(`Modbus TCP ${HOST}:${MODBUS_PORT} (Unit ID 1; DI=FC02, DO=FC01/05/15)`);
  console.log(`MQTT       ${HOST}:${MQTT_PORT} (${topicRoot()}/...)`);
  console.log(`MQTT state topic: ${topicRoot()}/state`);
  console.log(`MQTT input command topic: ${topicRoot()}/inputs/set`);
  console.log(`MQTT output command topic: ${topicRoot()}/outputs/set`);
  publishState(null);
}

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

function check() {
  const request = (tid, unit, pdu) => {
    const frame = Buffer.alloc(7 + pdu.length);
    frame.writeUInt16BE(tid, 0);
    frame.writeUInt16BE(0, 2);
    frame.writeUInt16BE(pdu.length + 1, 4);
    frame[6] = unit;
    Buffer.from(pdu).copy(frame, 7);
    return frame;
  };
  updateConfig({ deviceId: 'CHECK', channels: 8 });
  const readResponse = modbusRequest(request(1, 1, [0x02, 0, 0, 0, 8]));
  assert(readResponse[7] === 0x02 && readResponse[8] === 1, 'FC02 returns one byte for eight DIs');
  const writeResponse = modbusRequest(request(2, 1, [0x05, 0, 2, 0xff, 0]));
  assert(writeResponse[7] === 0x05 && outputs[2] === true, 'FC05 updates DO03');
  const coilResponse = modbusRequest(request(3, 1, [0x01, 0, 0, 0, 8]));
  assert(coilResponse[7] === 0x01 && coilResponse[9] === 0x04, 'FC01 reads the updated coil image');
  const multiWrite = modbusRequest(request(4, 1, [0x0f, 0, 0, 0, 2, 1, 0x03]));
  assert(multiWrite[7] === 0x0f && outputs[0] && outputs[1], 'FC15 updates multiple coils');
  const badAddress = modbusRequest(request(5, 1, [0x02, 0, 8, 0, 1]));
  assert(badAddress[7] === 0x82 && badAddress[8] === 0x02, 'out-of-range read returns illegal-address exception');
  const rest = setChannel('DI01', 1, 'check', 'REST');
  assert(!rest.error && inputs[0] === true, 'REST channel update changes shared state');
  const invalid = setChannel('DO99', 1, 'check', 'REST');
  assert(Boolean(invalid.error), 'invalid channel is rejected');
  const previousTopic = mqttTopic;
  assert(Boolean(updateConfig({ mqttTopic: 'invalid/+' }).error) && mqttTopic === previousTopic, 'invalid MQTT topics are rejected without partial config changes');
  console.log('digital I/O bridge check passed');
}

if (process.argv.includes('--check')) {
  check();
} else if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  start().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  process.on('SIGINT', () => void close().then(() => process.exit(0)));
  process.on('SIGTERM', () => void close().then(() => process.exit(0)));
}
