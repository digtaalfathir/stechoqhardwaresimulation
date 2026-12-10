#!/usr/bin/env node
/**
 * Remote I/O bridge — a generic Modbus remote I/O for practice.
 *
 * One shared I/O image (DI / DO, 1–16 channels each) is served three ways:
 * a Modbus TCP server, a small MQTT 3.1.1 broker, and an HTTP API the
 * workspace polls. One file, Node built-ins only, loopback only:
 *
 *   node remote-io-bridge.mjs                       HTTP 8205 · Modbus 1502 · MQTT 1884
 *   node remote-io-bridge.mjs --http-port 8305 --modbus-port 1503 --mqtt-port 1885
 *   RIO_HTTP_PORT=8305 RIO_MODBUS_PORT=1503 RIO_MQTT_PORT=1885 node remote-io-bridge.mjs
 *   node remote-io-bridge.mjs --check               self-check, then exit
 *
 * The ports stay clear of the IoT Node practice server (MQTT 1883) and the
 * IoT Node bridge (8202). The MQTT broker has no authentication, which is why
 * every listener binds to 127.0.0.1 and nothing else.
 */
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const BODY_MAX = 64 * 1024;
const LOG_MAX = 300;
const DEVICE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const INSTANCE_ID = randomUUID();

/** --name value, --name=value, then the environment (RIO_*, or the older DIO_*), then the default. */
function portSetting(name, env, fallback) {
  const flag = `--${name}`;
  const at = process.argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
  const raw =
    at < 0
      ? process.env[`RIO_${env}`] ?? process.env[`DIO_${env}`] ?? fallback
      : process.argv[at].includes('=')
        ? process.argv[at].split('=')[1]
        : process.argv[at + 1];
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`${flag} must be a port number from 0 to 65535 (got ${raw})`);
    process.exit(2);
  }
  return port;
}

const HTTP_PORT = portSetting('http-port', 'HTTP_PORT', 8205);
const MODBUS_PORT = portSetting('modbus-port', 'MODBUS_PORT', 1502);
const MQTT_PORT = portSetting('mqtt-port', 'MQTT_PORT', 1884);
/** What each listener really got (a port of 0 asks the OS for a free one). */
const bound = { http: HTTP_PORT, modbus: MODBUS_PORT, mqtt: MQTT_PORT };

const modbusClients = new Set();
const events = [];
let seq = 0;
let deviceId = 'RIO-01';
let mqttTopic = 'stechoq/rio/RIO-01';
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
      rest: `http://${HOST}:${bound.http}/api/io`,
      modbusTcp: `${HOST}:${bound.modbus}`,
      unitId: 1,
      mqtt: `${HOST}:${bound.mqtt}`,
      topics: {
        state: `${topicRoot()}/state`,
        events: `${topicRoot()}/events`,
        setInputs: `${topicRoot()}/inputs/set`,
        setOutputs: `${topicRoot()}/outputs/set`,
      },
    },
    clients: { modbus: modbusClients.size, mqtt: mqttSessions.size },
  };
}

function record(event) {
  const entry = { seq: ++seq, at: new Date().toISOString(), ...event };
  events.push(entry);
  if (events.length > LOG_MAX) events.shift();
  return entry;
}

function publish(topic, value, retain = false) {
  deliver(topic, Buffer.from(JSON.stringify(value)), retain);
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
    frame:
      transport === 'REST'
        ? {
            protocol: 'REST',
            direction: 'inbound',
            summary: `REST set ${channel.name}`,
            detail: `POST /api/io/inputs or /api/io/outputs\n${JSON.stringify({ channel: channel.name, value: level ? 1 : 0 }, null, 2)}`,
            live: true,
          }
        : undefined,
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

// --- Modbus TCP --------------------------------------------------------------------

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
  const setCoil = (index, value) => setChannel(channelName('DO', index), value, 'modbus', 'Modbus TCP');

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

/** Every request is logged for the workspace; MQTT only hears about changes (setChannel publishes those). */
function handleModbusFrame(request, client) {
  const response = modbusRequest(request);
  const pdu = request.subarray(7);
  const exception = response.length > 7 && (response[7] & 0x80) !== 0;
  record({
    source: 'modbus',
    protocol: 'Modbus TCP',
    op: exception ? 'exception' : 'request',
    summary: `${client} FC${String(pdu[0]).padStart(2, '0')} ${exception ? 'exception' : 'request'}`,
    payload: { client, function_code: pdu[0], exception: exception ? response[8] : undefined },
    frame: {
      protocol: 'Modbus TCP',
      direction: 'inbound',
      summary: `${client} → ${HOST}:${bound.modbus}`,
      detail: `RX ${hex(request)}\nTX ${hex(response)}`,
      live: true,
    },
  });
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

// --- MQTT 3.1.1 broker ----------------------------------------------------------------
//
// Enough of a broker for MQTT Explorer, mosquitto_sub / _pub and paho clients:
// CONNECT (3.1 and 3.1.1), PUBLISH QoS 0/1/2 in (acknowledged; delivered at
// QoS 0, which is what SUBACK grants), SUBSCRIBE / UNSUBSCRIBE with + and #,
// retained messages, last will, keep-alive, PINGREQ, DISCONNECT. No auth, no
// persistent sessions.

const MQTT_PACKET_MAX = 256 * 1024;
/** clientId -> { id, socket, subs: Set<filter>, will, peer } */
const mqttSessions = new Map();
/** topic -> payload */
const retained = new Map();

function remainingLength(n) {
  const out = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

const mqttPacket = (type, flags, body) => Buffer.concat([Buffer.from([(type << 4) | flags]), remainingLength(body.length), body]);
const mqttString = (text) => {
  const bytes = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(bytes.length);
  return Buffer.concat([head, bytes]);
};
const publishPacket = (topic, payload, retain) => mqttPacket(3, retain ? 1 : 0, Buffer.concat([mqttString(topic), payload]));

/** Topic filter matching per MQTT 3.1.1 §4.7: + is one level, # the rest; $-topics skip leading wildcards. */
export function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  if (topic.startsWith('$') && (f[0] === '+' || f[0] === '#')) return false;
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length || (f[i] !== '+' && f[i] !== t[i])) return false;
  }
  return f.length === t.length;
}

const validFilter = (filter) => {
  if (!filter) return false;
  const levels = filter.split('/');
  return levels.every((level, i) => (level === '#' ? i === levels.length - 1 : level === '+' || !/[+#]/.test(level)));
};
const validTopic = (topic) => topic.length > 0 && !/[+#\u0000]/.test(topic);

/** Forward to every matching subscriber; a retain flag stores (or, with an empty payload, clears) the topic. */
function deliver(topic, payload, retain) {
  if (retain) {
    if (payload.length) retained.set(topic, payload);
    else retained.delete(topic);
  }
  let frame = null;
  for (const session of mqttSessions.values()) {
    for (const filter of session.subs) {
      if (!topicMatches(filter, topic)) continue;
      session.socket.write((frame ??= publishPacket(topic, payload, false)));
      break;
    }
  }
}

function onClientPublish(topic, payload, session) {
  const root = topicRoot();
  if (topic !== `${root}/inputs/set` && topic !== `${root}/outputs/set`) return;
  record({
    source: 'mqtt',
    protocol: 'MQTT',
    op: 'publish',
    summary: `${session.id} PUBLISH ${topic}`,
    payload: payload.toString('utf8').slice(0, 1000),
    frame: { protocol: 'MQTT', direction: 'inbound', summary: `PUBLISH ${topic}`, detail: payload.toString('utf8'), live: true },
  });
  setFromMqtt(topic, payload);
}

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

function mqttConnection(socket) {
  const peer = `${socket.remoteAddress ?? 'local'}:${socket.remotePort ?? 0}`;
  let pending = Buffer.alloc(0);
  let session = null;
  let idle = null;
  const arm = () => {
    clearTimeout(idle);
    // A client that goes quiet for 1.5 × its keep-alive is gone (§3.1.2.10).
    if (session?.keepAlive) idle = setTimeout(() => socket.destroy(), session.keepAlive * 1500);
  };

  const handle = (type, flags, body) => {
    if (!session && type !== 1) throw new Error('the first packet must be CONNECT');
    let at = 0;
    const readString = () => {
      if (at + 2 > body.length) throw new Error('truncated string');
      const length = body.readUInt16BE(at);
      if (at + 2 + length > body.length) throw new Error('truncated string');
      const value = body.subarray(at + 2, at + 2 + length);
      at += 2 + length;
      return value;
    };
    const packetId = () => {
      const id = body.readUInt16BE(at);
      at += 2;
      return id;
    };

    switch (type) {
      case 1: {
        if (session) throw new Error('second CONNECT');
        const protocol = readString().toString();
        const level = body[at++];
        const connectFlags = body[at++];
        const keepAlive = body.readUInt16BE(at);
        at += 2;
        if (!((protocol === 'MQTT' && level === 4) || (protocol === 'MQIsdp' && level === 3))) {
          socket.end(Buffer.from([0x20, 2, 0, 1])); // unacceptable protocol version
          return;
        }
        let id = readString().toString();
        if (!id) {
          if (!(connectFlags & 0x02)) {
            socket.end(Buffer.from([0x20, 2, 0, 2])); // identifier rejected
            return;
          }
          id = `anon-${randomUUID().slice(0, 8)}`;
        }
        let will = null;
        if (connectFlags & 0x04) {
          const topic = readString().toString();
          will = { topic, payload: Buffer.from(readString()), retain: (connectFlags & 0x20) !== 0 };
        }
        if (connectFlags & 0x80) readString(); // username — accepted, not checked
        if (connectFlags & 0x40) readString(); // password — accepted, not checked
        mqttSessions.get(id)?.socket.destroy(); // a second connection with the same id takes over
        session = { id, socket, subs: new Set(), will, keepAlive, peer };
        mqttSessions.set(id, session);
        socket.write(Buffer.from([0x20, 2, 0, 0]));
        record({ source: 'mqtt', protocol: 'MQTT', op: 'connect', summary: `${id} connected from ${peer}` });
        return;
      }
      case 3: {
        const qos = (flags >> 1) & 3;
        if (qos === 3) throw new Error('QoS 3 does not exist');
        const topic = readString().toString();
        const id = qos > 0 ? packetId() : 0;
        if (!validTopic(topic)) throw new Error(`invalid topic name "${topic}"`);
        const payload = Buffer.from(body.subarray(at));
        if (qos === 1) socket.write(Buffer.from([0x40, 2, id >> 8, id & 0xff]));
        if (qos === 2) socket.write(Buffer.from([0x50, 2, id >> 8, id & 0xff]));
        deliver(topic, payload, (flags & 1) === 1);
        onClientPublish(topic, payload, session);
        return;
      }
      case 6: {
        const id = packetId();
        socket.write(Buffer.from([0x70, 2, id >> 8, id & 0xff])); // PUBREL -> PUBCOMP
        return;
      }
      case 8: {
        if (flags !== 2) throw new Error('malformed SUBSCRIBE');
        const id = packetId();
        const granted = [];
        const added = [];
        while (at < body.length) {
          const filter = readString().toString();
          at++; // requested QoS — everything is delivered at QoS 0
          if (validFilter(filter)) {
            session.subs.add(filter);
            added.push(filter);
            granted.push(0);
          } else {
            granted.push(0x80);
          }
        }
        if (!granted.length) throw new Error('SUBSCRIBE without a filter');
        socket.write(mqttPacket(9, 0, Buffer.from([id >> 8, id & 0xff, ...granted])));
        for (const [topic, payload] of retained) {
          if (added.some((filter) => topicMatches(filter, topic))) socket.write(publishPacket(topic, payload, true));
        }
        return;
      }
      case 10: {
        if (flags !== 2) throw new Error('malformed UNSUBSCRIBE');
        const id = packetId();
        while (at < body.length) session.subs.delete(readString().toString());
        socket.write(Buffer.from([0xb0, 2, id >> 8, id & 0xff]));
        return;
      }
      case 12:
        socket.write(Buffer.from([0xd0, 0]));
        return;
      case 14:
        session.will = null; // a clean goodbye drops the will
        socket.end();
        return;
      default:
        throw new Error(`unsupported packet type ${type}`);
    }
  };

  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      let length = 0;
      let multiplier = 1;
      let i = 1;
      let byte;
      do {
        if (i >= pending.length) return; // the length itself is not all here yet
        if (i > 4) return socket.destroy();
        byte = pending[i++];
        length += (byte & 0x7f) * multiplier;
        multiplier *= 128;
      } while (byte & 0x80);
      if (length > MQTT_PACKET_MAX) return socket.destroy();
      if (pending.length < i + length) return;
      const head = pending[0];
      const body = pending.subarray(i, i + length);
      pending = pending.subarray(i + length);
      try {
        handle(head >> 4, head & 0x0f, body);
      } catch (error) {
        record({ source: 'mqtt', protocol: 'MQTT', op: 'invalid', summary: `${session?.id ?? peer}: ${error.message} — disconnected` });
        return socket.destroy();
      }
      if (socket.destroyed) return;
      arm();
    }
  });
  socket.on('close', () => {
    clearTimeout(idle);
    if (!session || mqttSessions.get(session.id) !== session) return;
    mqttSessions.delete(session.id);
    if (session.will) deliver(session.will.topic, session.will.payload, session.will.retain);
    record({ source: 'mqtt', protocol: 'MQTT', op: 'disconnect', summary: `${session.id} disconnected` });
  });
  socket.on('error', () => {});
}

const mqttServer = net.createServer(mqttConnection);

// --- HTTP API for the workspace and REST clients --------------------------------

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
  const url = new URL(req.url ?? '/', `http://${HOST}:${bound.http}`);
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

// --- lifecycle -----------------------------------------------------------------------

function listen(server, port, name) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(new Error(`${name} could not listen on ${HOST}:${port}: ${error.message}`));
    server.once('error', onError);
    server.listen(port, HOST, () => {
      server.off('error', onError);
      resolve(server.address().port);
    });
  });
}

async function close() {
  for (const socket of modbusClients) socket.destroy();
  for (const session of mqttSessions.values()) session.socket.destroy();
  await Promise.all(
    [httpServer, modbusServer, mqttServer].map(
      (server) => new Promise((resolve) => (server.listening ? server.close(resolve) : resolve())),
    ),
  );
}

async function start() {
  try {
    bound.http = await listen(httpServer, HTTP_PORT, 'HTTP');
    bound.modbus = await listen(modbusServer, MODBUS_PORT, 'Modbus TCP');
    bound.mqtt = await listen(mqttServer, MQTT_PORT, 'MQTT');
  } catch (error) {
    await close();
    throw error;
  }
  console.log(`Remote I/O bridge ready on ${HOST} — open the Remote I/O (Modbus) workspace`);
  console.log(`HTTP       http://${HOST}:${bound.http}/api/io/state`);
  console.log(`Modbus TCP ${HOST}:${bound.modbus} (Unit ID 1; DI = FC02, DO = FC01 / FC05 / FC15)`);
  console.log(`MQTT       ${HOST}:${bound.mqtt} (no authentication, loopback only)`);
  console.log(`  state    ${topicRoot()}/state (retained)`);
  console.log(`  events   ${topicRoot()}/events`);
  console.log(`  commands ${topicRoot()}/inputs/set · ${topicRoot()}/outputs/set`);
  publishState(null);
}

// --- self-check ------------------------------------------------------------------------

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
}

/** Reads framed replies off a socket: next(n) resolves once n bytes have arrived. */
function reader(socket) {
  let buffer = Buffer.alloc(0);
  let waiting = null;
  const flush = () => {
    if (waiting && buffer.length >= waiting.n) {
      const out = buffer.subarray(0, waiting.n);
      buffer = buffer.subarray(waiting.n);
      const { resolve } = waiting;
      waiting = null;
      resolve(out);
    }
  };
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    flush();
  });
  return (n) =>
    new Promise((resolve, reject) => {
      waiting = { n, resolve };
      setTimeout(() => reject(new Error(`FAIL: timed out waiting for ${n} bytes`)), 2000).unref();
      flush();
    });
}

const connectTo = (port) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, HOST, () => resolve(socket));
    socket.once('error', reject);
  });

async function check() {
  const request = (tid, unit, pdu) => {
    const frame = Buffer.alloc(7 + pdu.length);
    frame.writeUInt16BE(tid, 0);
    frame.writeUInt16BE(0, 2);
    frame.writeUInt16BE(pdu.length + 1, 4);
    frame[6] = unit;
    Buffer.from(pdu).copy(frame, 7);
    return frame;
  };

  // Port settings: argument, then environment, then the defaults.
  assert(HTTP_PORT === 8205 && MODBUS_PORT === 1502 && MQTT_PORT === 1884, 'default ports are 8205 / 1502 / 1884');

  // Modbus codec.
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
  assert(modbusRequest(request(6, 1, [0x03, 0, 0, 0, 1]))[8] === 0x01, 'an unsupported function returns illegal-function');
  const rest = setChannel('DI01', 1, 'check', 'REST');
  assert(!rest.error && inputs[0] === true, 'REST channel update changes shared state');
  assert(Boolean(setChannel('DO99', 1, 'check', 'REST').error), 'invalid channel is rejected');
  const previousTopic = mqttTopic;
  assert(Boolean(updateConfig({ mqttTopic: 'invalid/+' }).error) && mqttTopic === previousTopic, 'invalid MQTT topics are rejected without partial config changes');

  // Topic filters.
  assert(topicMatches('a/+/c', 'a/b/c') && !topicMatches('a/+/c', 'a/b/x'), '+ matches one level');
  assert(topicMatches('a/#', 'a') && topicMatches('a/#', 'a/b/c') && topicMatches('#', 'a/b'), '# matches the rest, parent included');
  assert(!topicMatches('#', '$SYS/x') && topicMatches('$SYS/#', '$SYS/x'), '$-topics are skipped by leading wildcards');
  assert(!validFilter('a/#/b') && !validFilter('a+') && validFilter('a/+/#'), 'filters are validated');

  // Live: a Modbus client and two MQTT clients against the real listeners, on free ports.
  const modbusPort = await listen(modbusServer, 0, 'Modbus TCP');
  const mqttPort = await listen(mqttServer, 0, 'MQTT');
  try {
    const mb = await connectTo(modbusPort);
    const mbNext = reader(mb);
    mb.write(request(7, 1, [0x05, 0, 7, 0xff, 0]));
    assert((await mbNext(12))[7] === 0x05 && outputs[7] === true, 'FC05 over TCP sets DO08');
    mb.write(request(8, 1, [0x02, 0, 0, 0, 8]));
    const fc02 = await mbNext(10);
    assert(fc02.readUInt16BE(0) === 8 && fc02[7] === 0x02 && (fc02[9] & 1) === 1, 'FC02 over TCP reads DI01 ON, echoing the transaction id');
    mb.destroy();

    const connect = (id, will) => {
      const flags = 0x02 | (will ? 0x04 : 0);
      const body = Buffer.concat([
        mqttString('MQTT'),
        Buffer.from([4, flags, 0, 30]),
        mqttString(id),
        ...(will ? [mqttString(will.topic), mqttString(will.payload)] : []),
      ]);
      return mqttPacket(1, 0, body);
    };
    const subscribe = (id, filter) => mqttPacket(8, 2, Buffer.concat([Buffer.from([0, id]), mqttString(filter), Buffer.from([0])]));
    const readPacket = async (next) => {
      const first = (await next(1))[0];
      let length = 0;
      for (let multiplier = 1; ; multiplier *= 128) {
        const byte = (await next(1))[0];
        length += (byte & 0x7f) * multiplier;
        if (!(byte & 0x80)) break;
      }
      return { type: first >> 4, flags: first & 15, body: await next(length) };
    };
    const topicOf = (p) => p.body.subarray(2, 2 + p.body.readUInt16BE(0)).toString();
    const payloadOf = (p) => p.body.subarray(2 + p.body.readUInt16BE(0)).toString();

    const watcher = await connectTo(mqttPort);
    const wNext = reader(watcher);
    watcher.write(connect('watcher'));
    assert((await wNext(4)).equals(Buffer.from([0x20, 2, 0, 0])), 'CONNECT is accepted');
    publishState(null); // retain a state the subscription should receive at once
    watcher.write(subscribe(1, 'stechoq/rio/#'));
    assert((await wNext(5)).equals(Buffer.from([0x90, 3, 0, 1, 0])), 'SUBACK grants QoS 0');
    const retainedState = await readPacket(wNext);
    assert(retainedState.type === 3 && (retainedState.flags & 1) === 1 && topicOf(retainedState) === 'stechoq/rio/RIO-01/state', 'the retained state arrives with the retain flag');

    const commander = await connectTo(mqttPort);
    const cNext = reader(commander);
    commander.write(connect('commander', { topic: 'stechoq/rio/will', payload: 'gone' }));
    await cNext(4);
    const command = JSON.stringify({ channel: 'DI05', value: 1 });
    commander.write(mqttPacket(3, 2, Buffer.concat([mqttString('stechoq/rio/RIO-01/inputs/set'), Buffer.from([0, 9]), Buffer.from(command)])));
    assert((await cNext(4)).equals(Buffer.from([0x40, 2, 0, 9])), 'QoS 1 PUBLISH is acknowledged');
    assert(inputs[4] === true, 'an MQTT command sets DI05');
    const seen = [];
    for (let i = 0; i < 3; i++) seen.push(await readPacket(wNext));
    assert(seen.some((p) => topicOf(p) === 'stechoq/rio/RIO-01/inputs/set' && payloadOf(p) === command), 'the command reaches other subscribers');
    assert(seen.some((p) => topicOf(p) === 'stechoq/rio/RIO-01/events' && payloadOf(p).includes('DI05')), 'the change is published on /events');
    assert(seen.every((p) => (p.flags & 1) === 0), 'live deliveries carry no retain flag');
    commander.write(Buffer.from([0xc0, 0]));
    assert((await cNext(2)).equals(Buffer.from([0xd0, 0])), 'PINGREQ is answered');
    commander.destroy(); // no DISCONNECT, so the will goes out
    const will = await readPacket(wNext);
    assert(topicOf(will) === 'stechoq/rio/will' && payloadOf(will) === 'gone', 'the last will is published on an abrupt close');
    watcher.write(Buffer.from([0xe0, 0]));
    watcher.destroy();
  } finally {
    await close();
  }
  console.log('remote I/O bridge check passed');
}

if (process.argv.includes('--check')) {
  check().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
} else if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  start().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  process.on('SIGINT', () => void close().then(() => process.exit(0)));
  process.on('SIGTERM', () => void close().then(() => process.exit(0)));
}
