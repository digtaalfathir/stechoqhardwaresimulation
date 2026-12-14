/**
 * Engine self-check: `npm run check`.
 *
 * Covers the logic the UI cannot: config validation, the state machines, event
 * envelopes and timer cleanup. Runs headless — the engine has no DOM deps.
 */
import { simulators, getSimulator, plannedSimulators, CATEGORIES } from './registry';
import { ANTENNA, BENCH, RfidHandheldSimulator, judge, noteTone, quality } from './rfid/rfid-handheld';
import type { MasterFetch } from './rfid/master-data';
import { LOAD_SIZE, RfidReaderSimulator } from './rfid/rfid-reader';
import { NutrunnerSimulator } from './nutrunner/nutrunner';
import { DigitalIoSimulator, packBits } from './digital-io/digital-io';
import { McPlcSimulator, parseRegister } from './plc/mc-plc';
import { IotNodeSimulator, memoryStore, type SendRequest, type SendResult } from './iot-node/iot-node';
import {
  T as FW,
  backoffSequence,
  buildPayload,
  epochToIso8601,
  evalOutput,
  loadConfig,
  parseAck,
  parseRules,
  resolveSeq,
  tenths,
  voltageToPwm,
  activeInterface,
} from './iot-node/firmware';
import { CameraSimulator, type Poll } from './camera/camera';
import { DEMO_DURATION_S, DEMO_SIDECAR, keyAt, parseSidecar, resultsCsv, resultsJson, summaryCsv, tally, type ScoredResult } from './camera/vision';
import { httpPost, randomEpc, withResponse } from './core/wire';
import { MID_0061_FIELDS, NUL, describe, telegram, numField } from './nutrunner/open-protocol';
import type { TransportResponse } from './core/types';

/** Stand-in for the network: the check must never make a real request. */
const accepted: TransportResponse = {
  ok: true,
  status: 201,
  statusText: 'Created',
  message: 'log saved',
  durationMs: 12,
};
const rejected: TransportResponse = {
  ok: false,
  status: 422,
  statusText: 'Unprocessable Entity',
  message: 'rr_type is required',
  durationMs: 9,
};
const blocked: TransportResponse = {
  ok: false,
  status: 0,
  statusText: '',
  message: '',
  durationMs: 3,
  error: 'Could not reach example.test. The browser blocked the request.',
};

// Deliberately not an `asserts cond` signature: TypeScript would narrow device
// status and phase permanently and then reject every later comparison.
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Master data as a host would serve it, without a host. */
const MASTER: MasterFetch = {
  ok: true,
  data: {
    rrTypes: ['T1B', 'T1R', 'SP3'],
    factories: [
      { id: 200, code: '5022', name: 'DENSO INDONESIA' },
      { id: 234, code: '721B', name: 'KUO' },
    ],
  },
  reports: [],
};

/** Every handheld in this check reads master data from the fixture, not the network. */
function offline(sim: RfidHandheldSimulator, fetchMaster: () => Promise<MasterFetch> = async () => MASTER) {
  sim.fetchMaster = fetchMaster;
  return sim;
}

async function main() {
  // --- registry contract ---
  assert(simulators.length === 7, 'registry exposes the live devices');
  assert(
    simulators.map((s) => s.meta.id).join(',') === 'rfid-handheld,rfid-reader,nutrunner,iot-node,camera,amr,plc',
    'the live devices are the two readers, the nutrunner, the IoT Node, the camera, the AMR and the PLC',
  );
  assert(
    !plannedSimulators.some((p) => p.id === 'digital-io' || p.id === 'plc' || p.id === 'industrial-camera'),
    'a live device is no longer listed as planned',
  );
  assert(new Set(simulators.map((s) => s.meta.id)).size === simulators.length, 'simulator ids are unique');
  const allIds = [...simulators.map((s) => s.meta.id), ...plannedSimulators.map((s) => s.id)];
  assert(new Set(allIds).size === allIds.length, 'catalog ids do not collide with live ids');
  for (const s of [...simulators, ...plannedSimulators]) {
    const category = 'meta' in s ? s.meta.category : s.category;
    assert(CATEGORIES.includes(category), `${'meta' in s ? s.meta.id : s.id} has a known category`);
  }
  assert(getSimulator('nope') === undefined, 'unknown id resolves to undefined');
  for (const s of simulators) {
    const rows = s.stateRows();
    assert(Array.isArray(rows), `${s.meta.id} reports state rows as an array`);
    assert(
      rows.every((r) => typeof r.label === 'string' && typeof r.value === 'string'),
      `${s.meta.id} state rows are label/value pairs`,
    );
    assert(Object.keys(s.samplePayload()).length > 0, `${s.meta.id} documents a sample payload`);
    assert(s.actions.some((a) => a.id === 'reset'), `${s.meta.id} can be reset`);
  }

  // --- nothing runs before the configuration is applied ---
  for (const Device of [RfidHandheldSimulator, RfidReaderSimulator, NutrunnerSimulator, DigitalIoSimulator]) {
    const fresh = new Device();
    if (fresh instanceof RfidHandheldSimulator) offline(fresh);
    assert(fresh.status === 'OFFLINE', `${fresh.meta.id} starts offline`);
    const action = fresh.actions.find((a) => a.id !== 'reset')!;
    fresh.run(action.id);
    assert(fresh.status === 'OFFLINE', `${fresh.meta.id} stays offline when an action is attempted`);
    assert(fresh.events[0].name === 'DEVICE_OFFLINE', `${fresh.meta.id} says why the action was ignored`);
    assert(fresh.events.length === 1, `${fresh.meta.id} runs nothing else while offline`);
    fresh.applyConfig({});
    assert(fresh.status === 'CONNECTED', `${fresh.meta.id} comes online once configured`);
    fresh.clearTimers();
  }
  const offlineDio = new DigitalIoSimulator();
  offlineDio.toggle('DI', 0);
  assert(!offlineDio.state.inputs[0], 'an offline I/O channel cannot be toggled from the grid');
  assert(offlineDio.transmission.sent === 0, 'and it sends nothing');

  // --- config validation is the trust boundary ---
  const rfid = offline(new RfidHandheldSimulator());
  let lastSentTo = '';
  let lastSentBody: unknown = null;
  rfid.sender = async (url, body) => {
    lastSentTo = url;
    lastSentBody = body;
    return accepted;
  };
  rfid.applyConfig({
    power: '999',
    antenna: '9',
    initial_year: '1999',
    mode: 'nonsense',
    rr_type: 'T1B',
    opname: false,
    baseUrl: 'https://my-own-host.test',
    reader_id: 'HACKED-READER',
  });
  assert(rfid.cfg('reader_id') === 'SIMULATOR-01', 'a read-only field ignores even a direct patch');
  assert(rfid.num('power') === 300, 'power clamps to the Zebra maximum of 300');
  assert(rfid.cfg('antenna') === '1', 'an antenna outside 1-8 is rejected');
  assert(rfid.cfg('initial_year') === '2026', 'a year outside the option list is rejected');
  assert(rfid.cfg('mode') === 'wo', 'a switch value outside its two options is rejected');
  assert(rfid.cfg('rr_type') === 'T1B', 'valid values are applied');
  rfid.applyConfig({ rr_type: 'NOT-IN-LIST' });
  assert(rfid.cfg('rr_type') === 'NOT-IN-LIST', 'RR type is a combo: values outside the list are allowed');
  rfid.applyConfig({ rr_type: 'T1B' });
  assert(rfid.bool('opname') === false, 'a checkbox stores a real boolean');
  assert(rfid.cfg('baseUrl') === 'https://my-own-host.test', 'a combo accepts a host outside its option list');
  rfid.applyConfig({ power: 'not-a-number' });
  assert(rfid.num('power') === 300, 'unparseable numbers leave the previous value intact');
  assert(rfid.status === 'CONNECTED', 'applying configuration brings the device online');

  // --- hold the trigger, release to send ---
  rfid.applyConfig({
    baseUrl: 'https://wms.suite.stechoq-j.com',
    endpoint: '/api/v1/warehouse-management/jmp/log-rfids/components/handheld',
    antenna: '3',
    initial_year: '2027',
    mode: 'register',
    opname: true,
    maker_name: 'check',
    factory_code: '5022',
    power: 200,
  });
  assert(
    rfid.url() === 'https://wms.suite.stechoq-j.com/api/v1/warehouse-management/jmp/log-rfids/components/handheld',
    `base url and endpoint join into one target (got ${rfid.url()})`,
  );

  const near = { x: ANTENNA.x + 80, y: ANTENNA.y };
  const mid = { x: ANTENNA.x + 150, y: ANTENNA.y + 40 };
  const far = { x: BENCH.width - 70, y: BENCH.height - 40 };
  rfid.clearBench();
  assert(rfid.addBenchTag('aaaa', near) === 'AAAA', 'a placed EPC is upper-cased');
  rfid.addBenchTag('BBBB', mid);
  rfid.addBenchTag('CCCC', far);
  assert(rfid.addBenchTag('AAAA') === null, 'the same tag cannot lie on the bench twice');
  assert(rfid.addBenchTag('not hex!') === null, 'an EPC must be hex');
  const listed = rfid.setBenchList(['bbbb', 'AAAA', 'DDDD', 'dddd', 'xyz!']);
  assert(
    listed.join() === 'XYZ!' && rfid.state.bench.map((t) => t.epc).join() === 'AAAA,BBBB,DDDD',
    `the bench list keeps, adds and drops tags (${rfid.state.bench.map((t) => t.epc)}; bad ${listed})`,
  );
  assert(rfid.state.bench.find((t) => t.epc === 'BBBB')!.x === Math.round(mid.x), 'a tag still listed stays where it lies');
  rfid.setBenchList(['AAAA', 'BBBB']);
  rfid.addBenchTag('CCCC', far);
  const tagAt = (epc: string) => rfid.state.bench.find((t) => t.epc === epc)!;
  assert(rfid.inRange(tagAt('AAAA')) && rfid.inRange(tagAt('BBBB')), 'near and mid tags are within range');
  assert(!rfid.inRange(tagAt('CCCC')), 'a far tag is out of range');

  rfid.pressTrigger();
  assert(rfid.state.scanning && rfid.status === 'SIMULATING', 'holding the trigger scans');
  await sleep(600);
  const held = rfid.state.session;
  assert(
    JSON.stringify(held.map((t) => t.epc).sort()) === JSON.stringify(['AAAA', 'BBBB']),
    `only tags in range are read (got ${held.map((t) => t.epc)})`,
  );
  assert(held.every((t) => t.reads > 1 && t.isNew), 'tags are read again and again, and are BARU');
  assert(held.find((t) => t.epc === 'AAAA')!.rssi > held.find((t) => t.epc === 'BBBB')!.rssi, 'a nearer tag answers stronger');
  assert(rfid.transmission.sent === 0, 'nothing is sent while the trigger is held');
  rfid.releaseTrigger();
  await sleep(30);
  assert(!rfid.state.scanning && rfid.status === 'CONNECTED', 'releasing the trigger stops the scan');
  assert(rfid.transmission.sent === 1, 'releasing sends exactly once');
  assert(rfid.state.send === 'sent' && rfid.state.failure === null, 'a delivered send reads as Terkirim');
  assert(lastSentTo === rfid.url(), 'the request goes to the joined base URL + endpoint');
  const scan = rfid.events.find((e) => e.name === 'RFID_SENT')!;
  const body = scan.payload;
  assert(body === lastSentBody, 'the body handed to the transport is the payload itself');
  const sentTags = body.idHex as { idHex: string; rssi: string }[];
  assert(
    JSON.stringify(sentTags.map((t) => t.idHex).sort()) === JSON.stringify(['AAAA', 'BBBB']),
    'the batch carries each unique tag once',
  );
  assert(
    sentTags.every((t) => JSON.stringify(Object.keys(t)) === '["idHex","rssi"]' && ['low', 'medium', 'strong'].includes(t.rssi)),
    `idHex is a list of { idHex, rssi } with a quality label, not dBm (got ${JSON.stringify(sentTags)})`,
  );
  assert(body.reader_id === 'SIMULATOR-01', 'the reader id is fixed to SIMULATOR-01');
  assert(body.antenna === '3' && body.initial_year === '2027', 'configured fields reach the payload');
  assert(body.mode === 'register' && body.opname === true, 'mode and opname reach the payload');
  assert(body.maker_name === 'check' && body.factory_code === '5022', 'free-text fields reach the payload');
  assert(!Number.isNaN(Date.parse(String(body.timestamp))), 'the payload timestamp is ISO-8601');
  assert(
    JSON.stringify(Object.keys(body)) ===
      JSON.stringify(['rr_type', 'maker_name', 'idHex', 'initial_year', 'reader_id', 'antenna', 'timestamp', 'opname', 'mode', 'factory_code']),
    'the payload carries exactly the agreed keys',
  );
  assert(scan.transport?.protocol === 'REST' && scan.transport.live === true, 'the send is a live REST frame');
  assert(scan.transport!.response?.status === 201, 'the frame carries the response status');
  assert(scan.transport!.detail.includes('log saved'), 'the frame shows the response message');
  assert(
    scan.transport!.detail.includes('POST /api/v1/warehouse-management/jmp/log-rfids/components/handheld'),
    'the frame posts to the configured endpoint path',
  );
  assert(rfid.events.some((e) => e.name === 'TRIGGER_RELEASED'), 'the release is logged');
  assert(rfid.state.log[0].ok && rfid.state.log[0].count === 2, 'the send lands in Riwayat Log');

  assert(quality({ reads: 339, rssi: -50 }) === 'strong', 'R:339 near the reader is Kuat');
  assert(quality({ reads: 36, rssi: -62 }) === 'medium', 'R:36 at a middling signal is Sedang');
  assert(quality({ reads: 3, rssi: -45 }) === 'weak', 'R:3 is Lemah however strong the signal');

  // Power is the range: at 0 nothing answers, and an empty scan sends nothing.
  rfid.applyConfig({ power: 0 });
  assert(rfid.range() === 0 && !rfid.inRange(tagAt('AAAA')), 'power 0 reaches nothing');
  rfid.pressTrigger();
  await sleep(250);
  rfid.releaseTrigger();
  await sleep(20);
  assert(rfid.state.session.length === 0, 'the trigger with tags on screen starts a new scan (Scan Baru)');
  assert(rfid.transmission.sent === 1, 'a scan that read nothing sends nothing');
  rfid.applyConfig({ power: 300 });
  assert(rfid.inRange({ epc: 'X', x: BENCH.width - 5, y: ANTENNA.y }), 'full power reaches the far end of the bench');
  assert(!rfid.inRange({ epc: 'X', x: ANTENNA.x + 75, y: ANTENNA.y - 150 }), 'a tag above the beam is not read, however near');
  rfid.setBenchWidth(900);
  assert(rfid.inRange({ epc: 'X', x: 895, y: ANTENNA.y }), 'a wider bench is still reached end to end at full power');
  rfid.setBenchWidth(BENCH.width);
  assert(rfid.state.bench.every((t) => t.x <= BENCH.width - 70), 'narrowing the bench pulls tags back onto it');
  rfid.applyConfig({ power: 200 });
  rfid.setPowerPreview(50);
  assert(!rfid.inRange(tagAt('BBBB'), rfid.state.powerPreview!) && rfid.inRange(tagAt('BBBB')), 'a previewed power is drawn, not used to read');
  rfid.setPowerPreview(null);

  // Lanjutkan keeps what is on screen, and those tags become LAMA.
  rfid.pressTrigger();
  await sleep(250);
  rfid.releaseTrigger();
  await sleep(20);
  const readsBefore = rfid.detected();
  rfid.continueScan();
  assert(rfid.state.session.every((t) => !t.isNew), 'Lanjutkan marks the earlier tags LAMA');
  await sleep(250);
  rfid.stopButton();
  await sleep(20);
  assert(rfid.detected() > readsBefore, 'Lanjutkan keeps counting on top of the earlier reads');
  assert(rfid.state.send === 'sent', 'Stop sends, like releasing the trigger');

  // --- a failed send keeps the tags, and asks before throwing them away ---
  rfid.sender = async () => rejected;
  rfid.newScan();
  await sleep(250);
  rfid.stopButton();
  await sleep(30);
  assert(rfid.state.send === 'failed' && rfid.unsent(), 'a rejected send leaves the tags unsent');
  assert(rfid.state.failure?.status === 422, 'the failure keeps the HTTP status');
  assert(rfid.state.failure?.message === 'rr_type is required', "and the server's own message");
  assert(rfid.events[0].name === 'RFID_SEND_FAILED' && rfid.events[0].tone === 'error', 'the failure is logged as an error');
  const unsentCount = rfid.state.session.length;

  rfid.pressTrigger();
  assert(rfid.state.prompt === 'trigger' && !rfid.state.scanning, 'the trigger asks first instead of dropping unsent tags');
  rfid.answerPrompt('cancel');
  assert(rfid.state.prompt === null && rfid.state.session.length === unsentCount, 'Batal changes nothing');
  rfid.pressTrigger();
  rfid.answerPrompt('discard');
  assert(rfid.state.session.length === 0 && !rfid.state.scanning, 'from the trigger, Buang only empties the list');

  rfid.pressTrigger();
  await sleep(200);
  rfid.releaseTrigger();
  await sleep(30);
  rfid.newScan();
  assert(rfid.state.prompt === 'button', 'Scan Baru asks too');
  rfid.sender = async () => accepted;
  rfid.answerPrompt('send');
  await sleep(30);
  assert(rfid.state.send === 'sent' && rfid.state.session.length > 0, 'Kirim dulu resends and keeps the list');

  rfid.sender = async () => rejected;
  rfid.pressTrigger();
  await sleep(200);
  rfid.releaseTrigger();
  await sleep(30);
  rfid.newScan();
  rfid.sender = async () => accepted;
  rfid.answerPrompt('discard');
  assert(rfid.state.scanning, 'from Scan Baru, Buang & scan baru starts scanning at once');
  rfid.stopButton();
  await sleep(30);

  // Kirim Ulang sends the same tags again.
  rfid.sender = async () => blocked;
  rfid.newScan();
  await sleep(200);
  rfid.stopButton();
  await sleep(30);
  assert(rfid.state.failure?.status === 0, 'an unreachable server has no status');
  assert(rfid.transmission.lastResponse?.error?.includes('blocked'), 'and explains itself');
  assert(rfid.events[0].transport!.detail.includes('--- no response ---'), 'the frame says no response arrived');
  rfid.sender = async () => accepted;
  const unsentTags = rfid.tags().join();
  assert(await rfid.send(), 'Kirim Ulang goes through once the server answers');
  assert(rfid.tags().join() === unsentTags && rfid.state.send === 'sent', 'the same tags were sent');

  // WO mode: the server's judgement shows under the summary.
  const woReply: TransportResponse = {
    ...accepted,
    status: 200,
    body: {
      status: true,
      data: {
        wo: { wo_number: 'WO.DEV-20261102-003', wo_type: 'devanning', qty_planning: 122, qty_actual: 162, items: [] },
        tags: [
          { note: 'Data Match' },
          { note: 'RFID Not Registered' },
          { note: 'Data Match, RFID In Stock' },
          { note: 'Data Match' },
          { note: 'Duplicate RFID Scanned' },
          { note: 'Type Not Match' },
          { note: null },
        ],
      },
    },
  };
  assert(rfid.state.judgement === null, 'no WO line before a WO answer');
  rfid.sender = async () => woReply;
  await rfid.send();
  const j = rfid.state.judgement!;
  assert(j?.wo?.number === 'WO.DEV-20261102-003' && j.wo.type === 'devanning' && j.wo.actual === 162 && j.wo.planning === 122, 'WO number, type and qty are read');
  assert(
    j.groups.map((g) => `${g.count} ${g.note}:${g.tone}`).join(' | ') ===
      '2 Data Match:match | 1 RFID Not Registered:missing | 1 Data Match, RFID In Stock:match | 1 Duplicate RFID Scanned:duplicate | 1 Type Not Match:other | 1 :other',
    `notes group by exact text in first-seen order (got ${j.groups.map((g) => `${g.count} ${g.note}:${g.tone}`).join(' | ')})`,
  );
  rfid.sender = async () => rejected;
  await rfid.send();
  assert(rfid.state.judgement === j, 'a failed send leaves the WO line as it was');
  rfid.sender = async () => accepted;
  await rfid.send();
  assert(rfid.state.judgement === null, 'an answer without data.tags (register mode) shows no line');
  rfid.sender = async () => woReply;
  await rfid.send();
  rfid.continueScan();
  assert(rfid.state.scanning && rfid.state.judgement !== null, 'Lanjutkan keeps the WO line while reading on');
  rfid.stopButton();
  await sleep(30);
  rfid.newScan();
  assert(rfid.state.judgement === null, 'Scan Baru clears the WO line');
  rfid.stopButton();
  await sleep(30);
  assert(judge({ data: { tags: [{ note: 'X' }] } })?.wo === null, 'tags without wo still give a line, without the WO prefix');
  assert(noteTone('Data Match, RFID Not Registered') === 'match', 'tones are checked top to bottom');

  // While a send is in flight the trigger is ignored until the result is in.
  let finish: (() => void) | null = null;
  rfid.sender = () =>
    new Promise<TransportResponse>((resolve) => {
      finish = () => resolve(accepted);
    });
  rfid.pressTrigger();
  await sleep(150);
  rfid.releaseTrigger();
  await sleep(10);
  assert(rfid.state.send === 'sending', 'the send is in flight');
  rfid.pressTrigger();
  assert(!rfid.state.scanning && !rfid.canStart(), 'the trigger is ignored while sending');
  finish!();
  await sleep(20);
  assert(rfid.state.send === 'sent', 'and works again once the result is in');
  rfid.sender = async (url, b) => {
    lastSentTo = url;
    lastSentBody = b;
    return accepted;
  };

  // --- Riwayat Log ---
  const failedEntry = rfid.state.log.find((e) => !e.ok)!;
  assert(failedEntry && rfid.canResend(failedEntry), 'a failed scan can be resent from the log');
  assert(await rfid.resendLog(failedEntry.id), 'the resend goes through');
  assert(lastSentTo === failedEntry.url, 'a resend goes to the original address');
  assert(lastSentBody === failedEntry.payload, 'with the original data, unchanged');
  assert(rfid.state.log[0].resentFrom === failedEntry.at, 'and is logged as a resend of that entry');
  for (let i = 0; i < 32; i++) await rfid.send();
  assert(rfid.state.log.length === 30, 'the log keeps the last 30 attempts');

  // --- controls report their own condition ---
  assert(rfid.actionState('pull-trigger').disabled !== true, 'Pull Trigger is available while idle');
  rfid.pressTrigger();
  assert(rfid.actionState('pull-trigger').active === true, 'Pull Trigger reads as running while held');
  rfid.releaseTrigger();
  await sleep(30);

  const logBefore = rfid.state.log.length;
  rfid.run('reset');
  assert(rfid.transmission.sent === 0 && rfid.state.session.length === 0, 'reset clears the session and counters');
  assert(rfid.state.log.length === logBefore, 'reset keeps Riwayat Log: it is diagnostics, not settings');
  assert(rfid.state.bench.length === 3, 'reset keeps the tags on the bench');
  assert(rfid.cfg('maker_name') === 'check', 'reset keeps the applied configuration');
  assert(rfid.events[0].name === 'DEVICE_RESET', 'reset is logged');

  // --- master data drives the dropdowns ---
  const master = new RfidHandheldSimulator();
  let fetches: string[] = [];
  master.fetchMaster = async (base) => {
    fetches.push(base);
    return MASTER;
  };
  const rrField = () => master.configFields.find((f) => f.key === 'rr_type')!;
  const facField = () => master.configFields.find((f) => f.key === 'factory_code')!;

  assert(master.cfg('maker_name') === 'Stechoq', 'Maker Name has a default');
  assert(master.cfg('baseUrl') === 'https://product.suite.stechoq-j.com', 'a fresh handheld points at the product host');
  await master.ensureMasterData();
  assert(fetches.length === 1, 'opening the workspace reads the master data once');
  assert(master.cfg('rr_type') === 'T1B' && master.cfg('factory_code') === '5022', 'an empty RR Type and Factory Code take the first host values');
  assert(master.state.master === 'ready', 'the device reports the lists as ready');
  assert(
    JSON.stringify(rrField().options) === JSON.stringify(['T1B', 'T1R', 'SP3']),
    'the RR type dropdown holds the host values, not the hardcoded list',
  );
  assert(
    JSON.stringify(facField().options) === JSON.stringify(['5022', '721B']),
    'the factory dropdown holds the codes',
  );
  assert(
    facField().optionLabels?.['5022'] === '5022 · DENSO INDONESIA',
    'a factory shows its name but stores its code',
  );

  // The same host is not read again and again.
  await master.ensureMasterData();
  assert(fetches.length === 1, 'the same base URL is not fetched twice');
  master.applyConfig({ antenna: '2' });
  await sleep(10);
  assert(fetches.length === 1, 'applying an unrelated change does not refetch');

  // A different host holds different master data, so it is read again.
  master.applyConfig({ baseUrl: 'https://wms.suite.stechoq-j.com' });
  await sleep(10);
  assert(fetches.length === 2, 'changing the base URL reloads the lists');
  assert(fetches[1] === 'https://wms.suite.stechoq-j.com', 'and reads from the new host');
  await master.ensureMasterData(true);
  assert(fetches.length === 3, 'a retry forces a reload');
  master.applyConfig({ factory_code: '721B' });
  await master.ensureMasterData(true);
  assert(master.cfg('factory_code') === '721B', 'a value already picked is never replaced by the default');

  // WR01 is the default factory wherever the host lists it, not just first.
  const wr = new RfidHandheldSimulator();
  wr.fetchMaster = async () => ({
    ...MASTER,
    data: { ...MASTER.data, factories: [...MASTER.data.factories, { id: 44, code: 'WR01', name: 'Warehouse RR' }] },
  });
  await wr.ensureMasterData();
  assert(wr.cfg('factory_code') === 'WR01', `an empty Factory Code takes WR01 when the host has it (got ${wr.cfg('factory_code')})`);

  // A failed read keeps whatever is usable and says what happened.
  const broken = new RfidHandheldSimulator();
  broken.fetchMaster = async () => ({
    ok: false,
    data: { rrTypes: [], factories: [] },
    reports: [
      {
        name: 'RR types',
        url: 'https://host.test/rr',
        ok: false,
        count: 0,
        status: 0,
        durationMs: 4,
        error: 'Could not reach host.test',
      },
    ],
    error: 'Could not reach host.test',
  });
  await broken.ensureMasterData();
  assert(broken.state.master === 'failed', 'a failed read is reported as failed');
  assert(broken.state.masterError?.includes('host.test'), 'and keeps the reason');
  assert(broken.events[0].name === 'MASTER_DATA_FAILED', 'the failure reaches the event log');
  assert(broken.events[0].transport?.summary.startsWith('GET '), 'the read shows up as a GET in the log');
  assert(
    broken.configFields.find((f) => f.key === 'rr_type')!.options!.length > 0,
    'the built-in RR types stay as a fallback when the host cannot be read',
  );

  // A failed refresh must not leave options on screen whose ids are gone.
  master.fetchMaster = async () => ({
    ok: false,
    data: { rrTypes: [], factories: [] },
    reports: [],
    error: 'host went away',
  });
  await master.ensureMasterData(true);
  assert(master.state.master === 'failed', 'the refresh failed');
  assert(facField().options!.length === 2, 'the previous factory options are still on screen');
  assert(master.factories().length === 2, 'and they are still usable, not just painted');
  master.applyConfig({ factory_code: '5022' });
  assert(master.factoryId() === 200, 'a factory picked from the stale list still resolves to its id');
  broken.clearTimers();
  master.clearTimers();

  // --- handheld replacement mode ---
  const repl = offline(new RfidHandheldSimulator());
  let replUrl = '';
  let replBody: Record<string, unknown> = {};
  repl.sender = async (url, body) => {
    replUrl = url;
    replBody = body as Record<string, unknown>;
    return accepted;
  };
  repl.applyConfig({ baseUrl: 'http://localhost:8000', mode: 'wo', replacement: true, opname: false });
  await sleep(10);
  assert(repl.state.master === 'ready', 'applying the configuration loads the master data');
  assert(repl.factories().length === 2, 'the factory list came from the host');
  assert(!repl.replacementActive(), 'replacement stays off outside register mode');
  assert(repl.bool('opname') === true, 'the replacement flag forces opname on even from a direct patch');

  repl.applyConfig({ mode: 'register', replacement: true, factory_code: '5022' });
  assert(repl.replacementActive(), 'register mode turns replacement on');
  assert(repl.factoryId() === 200, 'factory_id is the id from master data, not the code itself');
  assert(repl.selectedFactory()?.name === 'DENSO INDONESIA', 'the selected factory carries its name');
  assert(
    !repl.configFields.some((f) => f.key === 'factoryId' || f.key === 'replaceEndpoint'),
    'the replace endpoint and factory id are not configuration fields',
  );
  assert(
    repl.replaceUrl() === 'http://localhost:8000/api/v1/master/register-rfids/replace',
    `the replace endpoint joins onto the base URL (got ${repl.replaceUrl()})`,
  );

  // The first tag read stops the scan at once and asks for the old tag.
  repl.clearBench();
  repl.addBenchTag('E28068940000000000000703', { x: ANTENNA.x + 80, y: ANTENNA.y });
  repl.addBenchTag('E28068940000000000000704', { x: ANTENNA.x + 90, y: ANTENNA.y + 30 });
  const beforeOpen = repl.transmission.sent;
  repl.pressTrigger();
  await sleep(300);
  assert(repl.state.replacementOpen, 'a tag read in replacement mode opens the form');
  assert(!repl.state.scanning, 'the scanner stops when the form opens');
  assert(repl.state.session.length === 1, 'only the first tag is kept, not a bulk scan');
  assert(repl.newTag() === repl.state.session[0].epc, 'that tag is the new RFID');
  assert(repl.transmission.sent === beforeOpen, 'nothing is sent before the form is filled in');
  assert(repl.events[0].name === 'REPLACEMENT_SCANNED', 'the scan is logged as a replacement capture');
  repl.releaseTrigger();
  assert(repl.transmission.sent === beforeOpen, 'releasing the trigger does not send a scan batch');
  assert(!repl.canStart(), 'the trigger is ignored while the form is open');
  const newTag = repl.newTag();

  // An incomplete form is refused, not posted half-filled.
  assert((await repl.submitReplacement('', 'Tag damaged')) === false, 'an empty old tag is refused');
  assert(repl.events[0].name === 'REPLACEMENT_INCOMPLETE', 'the refusal says what is missing');
  assert(repl.events[0].payload.problem === 'no-old-tag', 'the refusal names the missing piece');
  assert(repl.transmission.sent === beforeOpen, 'a refused form sends nothing');
  assert(repl.replacementProblem('OLD', 'Tag damaged') === null, 'a complete form reports no problem');

  // A factory the host does not know has no id, so it cannot be posted.
  repl.applyConfig({ factory_code: 'NOT-IN-MASTER' });
  assert(repl.replacementProblem('OLD', 'Tag damaged') === 'unknown-factory', 'a factory outside the master data blocks it');
  assert(Number.isNaN(repl.factoryId()), 'and it has no id to guess at');
  assert((await repl.submitReplacement('OLD', 'Tag damaged')) === false, 'and it is refused, not sent as null');
  repl.applyConfig({ factory_code: '' });
  assert(repl.replacementProblem('OLD', 'Tag damaged') === 'no-factory', 'an empty factory blocks it too');
  repl.applyConfig({ factory_code: '5022' });

  // The real thing.
  assert(await repl.submitReplacement('  E2806894000050367572D095  ', 'Tag damaged'), 'a complete form is sent');
  assert(replUrl === repl.replaceUrl(), 'the replacement goes to the replace endpoint, not the scan endpoint');
  assert(
    JSON.stringify(Object.keys(replBody)) ===
      JSON.stringify(['old_rfid_number', 'new_rfid_number', 'replacement_remark', 'factory_id', 'opname']),
    `the replacement body carries exactly the agreed keys (got ${Object.keys(replBody)})`,
  );
  assert(replBody.old_rfid_number === 'E2806894000050367572D095', 'the old tag is trimmed');
  assert(replBody.new_rfid_number === newTag, 'the new tag is the scanned one');
  assert(replBody.replacement_remark === 'Tag damaged', 'the reason reaches the body');
  assert(replBody.factory_id === 200 && typeof replBody.factory_id === 'number', 'factory_id is the numeric id');
  assert(replBody.opname === true, 'opname rides along as a boolean');
  assert(repl.events[0].name === 'REPLACEMENT_SENT', 'a delivered replacement is logged as such');
  assert(!repl.state.replacementOpen && repl.state.session.length === 0, 'success closes the form and clears the list');
  assert(repl.state.log[0].kind === 'replacement' && repl.state.log[0].ok, 'the replacement lands in Riwayat Log');
  assert(!repl.canResend(repl.state.log[0]), 'a replacement that went through cannot be resent');

  // A rejected replacement keeps the form open so it can be retried without scanning again.
  repl.sender = async () => rejected;
  repl.pressTrigger();
  await sleep(300);
  assert(repl.state.replacementOpen, 'the form opens again on the next trigger pull');
  assert((await repl.submitReplacement('OLD-TAG', 'Tag unreadable')) === false, 'a rejected replacement reports failure');
  assert(repl.state.replacementOpen, 'a rejected replacement keeps the form open');
  assert(repl.state.replacementFailure?.status === 422, 'with the rejection to show');
  assert(repl.events[0].name === 'REPLACEMENT_FAILED', 'the rejection is logged');
  assert(repl.canResend(repl.state.log[0]), 'a failed replacement can be resent from the log');
  repl.closeReplacement();
  assert(!repl.state.replacementOpen && repl.state.session.length === 0, 'Batal closes the form and drops the tag');
  assert(repl.events[0].name === 'REPLACEMENT_CANCELLED', 'cancelling says nothing was sent');

  // Back in wo mode the handheld scans in bulk again.
  repl.sender = async () => accepted;
  repl.applyConfig({ mode: 'wo', replacement: false });
  const sweepBefore = repl.transmission.sent;
  repl.pressTrigger();
  await sleep(250);
  repl.releaseTrigger();
  await sleep(30);
  assert(repl.state.session.length === 2, 'a normal scan reads every tag in range');
  assert(repl.transmission.sent === sweepBefore + 1, 'and sends them once');
  assert(repl.events[0].name === 'RFID_SENT', 'a normal scan is still an RFID_SENT');
  assert(!repl.state.replacementOpen, 'no form appears outside replacement mode');
  repl.clearTimers();

  // --- rfid gate: a forklift drives a stack of RR through ---
  const gate = new RfidReaderSimulator();
  const batches: string[][] = [];
  gate.sender = async (_url, body) => {
    batches.push([...(body as { idHex: string[] }).idHex]);
    return accepted;
  };
  assert(gate.configFields.find((f) => f.key === 'interval')?.default === 3000, 'the gate defaults to a 3s interval');
  assert(
    gate.actions.map((a) => a.id).join(',') === 'pass,stop-pass,reset',
    'the gate offers a pass, stop and reset only',
  );
  assert(gate.tags().length === LOAD_SIZE, 'the default load is one full forklift');

  const gateTags = Array.from({ length: LOAD_SIZE }, (_, i) => `E2806894000040000000${String(i).padStart(4, '0')}`);
  gate.applyConfig({ baseUrl: 'https://wms.suite.stechoq-j.com', antenna: '4', interval: 500 });
  gate.setTagsText(gateTags.join('\n'));
  assert(batches.length === 0, 'an idle gate reports nothing: nothing is in the field');

  gate.run('pass');
  const pass = gate.state.pass!;
  assert(pass && gate.state.scanning && gate.status === 'SIMULATING', 'driving through starts a pass');
  assert(pass.sweepsPlanned >= 2 && pass.sweepsPlanned <= 4, `a pass plans 2-4 reports (got ${pass.sweepsPlanned})`);
  assert(pass.startedAt < pass.enterAt && pass.enterAt <= pass.leaveAt && pass.leaveAt < pass.endAt, 'in, through, out — in order');
  assert(gate.events[0].name === 'FORKLIFT_ENTERING', 'the forklift is announced');
  assert(gate.actionState('pass').disabled === true, 'a second forklift cannot drive in mid-pass');
  await sleep(100);
  assert(batches.length === 0, 'nothing is reported before the load reaches the antennas');

  // The load is fixed when the forklift sets off.
  gate.setTagsText([...gateTags, 'E28068940000400000009999'].join('\n'));
  await sleep(280);
  assert(batches.length === 1, 'the first report goes out as the load enters the field');
  const first = batches[0];
  assert(first.length > 0 && first.length < gateTags.length, `the first report is partial (got ${first.length}/${gateTags.length})`);

  const firstEvent = gate.events.find((e) => e.name === 'RFID_SENT')!;
  assert(
    JSON.stringify(Object.keys(firstEvent.payload)) === JSON.stringify(['reader_id', 'antenna', 'idHex', 'timestamp']),
    'the gate payload carries exactly reader_id, antenna, idHex and timestamp',
  );
  assert(firstEvent.payload.reader_id === 'SIMULATOR-02', 'the gate identifies itself as SIMULATOR-02');
  assert(firstEvent.payload.antenna === '4', 'the one configured antenna reaches the payload');
  assert(firstEvent.summary?.includes('covered'), 'the summary reports coverage progress');
  assert(gate.state.sweeps[0].fresh.length === first.length, 'the timeline records the report');

  await sleep(pass.endAt - Date.now() + 150);
  assert(gate.state.pass === null && !gate.state.scanning && gate.status === 'CONNECTED', 'the forklift drives off and the pass ends');
  assert(gate.events.some((e) => e.name === 'FORKLIFT_LEFT'), 'the pass end is announced');
  assert(batches.length === pass.sweepsPlanned, `one report per planned interval (${batches.length}/${pass.sweepsPlanned})`);
  const seen = new Set(batches.flat());
  assert(seen.size === gateTags.length, `every RR was reported before the forklift left (${seen.size}/${gateTags.length})`);
  assert(!seen.has('E28068940000400000009999'), 'a tag added mid-pass rides the next forklift, not this one');
  assert(batches.every((b) => new Set(b).size === b.length), 'a single report never lists the same tag twice');
  const coveredAt = batches.findIndex((_, i) => new Set(batches.slice(0, i + 1).flat()).size === gateTags.length);
  assert(batches.slice(0, coveredAt).every((b) => b.length < gateTags.length), 'no report before the last dumps the whole load');
  const covered = gate.events.find((e) => e.name === 'TAG_LIST_COVERED');
  assert(covered && Number(covered.payload.sweeps) === pass.sweepsPlanned, 'full coverage lands on the last planned report');
  const sweeps = gate.state.sweeps;
  assert(sweeps.every((s) => s.ok === true && s.status === 201), 'each report keeps its response for the timeline');
  assert(
    sweeps.every((s) => s.again.every((t) => !s.fresh.includes(t))),
    'a report splits cleanly into new and repeated tags',
  );

  // Over several passes the new/old mix moves and tags are repeated, or it is not a gate.
  gate.setTagsText(gateTags.join('\n'));
  const mixes: string[] = [];
  let repeats = 0;
  for (let i = 0; i < 3; i++) {
    gate.run('pass');
    const p = gate.state.pass!;
    await sleep(p.endAt - Date.now() + 120);
    mixes.push(...gate.state.sweeps.map((s) => `${s.fresh.length}+${s.again.length}`));
    repeats += gate.state.sweeps.reduce((n, s) => n + s.again.length, 0);
  }
  assert(gate.state.passes === 4, 'passes are counted');
  assert(new Set(mixes).size > 1, `the new/old mix varies between reports (got ${mixes.join(' ')})`);
  assert(repeats > 0, 'tags are re-reported while still in the field');

  // Stop aborts the pass; an empty forklift goes nowhere.
  gate.run('pass');
  gate.run('stop-pass');
  assert(gate.state.pass === null && gate.events[0].name === 'PASS_STOPPED', 'Stop aborts the pass');
  const sentBeforeStop = batches.length;
  await sleep(700);
  assert(batches.length === sentBeforeStop, 'a stopped pass reports nothing more');
  gate.setTagsText('');
  gate.run('pass');
  assert(gate.state.pass === null && gate.events[0].name === 'SCAN_NO_TAG', 'an empty forklift does not drive');
  gate.randomLoad();
  assert(gate.tags().length === LOAD_SIZE && gate.tags().every((t) => /^E2806894[0-9A-F]{16}$/.test(t)), 'a random load is 18 fresh EPCs');
  gate.clearTimers();

  // --- open protocol telegram format ---
  // The length field counts the header and the data but not the NUL.
  const empty = telegram({ mid: 1 });
  assert(empty.endsWith(NUL), 'a telegram is NUL terminated');
  assert(empty.length === 21, `an empty telegram is 20 bytes + NUL (got ${empty.length})`);
  assert(empty.slice(0, 4) === '0020', `the declared length excludes the NUL (got ${empty.slice(0, 4)})`);
  assert(empty.slice(4, 8) === '0001', 'the MID is zero padded to four digits');
  assert(empty.slice(8, 11) === '001', 'the revision defaults to 001');
  const withData = telegram({ mid: 5 }, '0060');
  assert(withData.slice(0, 4) === '0024', 'the length grows with the data');
  assert(
    describe(telegram({ mid: 61 }, numField(1, 7, 4)), [{ no: '01', label: 'Cell ID', width: 4 }]).some((l) =>
      l.includes('0007'),
    ),
    'the annotated view reads the field back out of the bytes',
  );
  assert(
    describe('0021' + '0061' + '001' + '0' + '01' + '01' + '    ', []).some((l) => l.includes('MISMATCH')),
    'a wrong length is reported, not hidden',
  );

  // --- nutrunner over open protocol ---
  const nut = new NutrunnerSimulator();
  assert(
    JSON.stringify(nut.meta.protocols) === JSON.stringify(['Open Protocol']),
    'the nutrunner speaks Open Protocol only',
  );
  nut.applyConfig({
    targetTorque: 40,
    tolerance: 10,
    targetAngle: 100,
    angleTolerance: 20,
    cellId: 3,
    channelId: 2,
    controllerName: 'STECHOQ NTR-01',
    psetId: 7,
    batchSize: 2,
    vin: 'JMP2026000123',
  });

  // Applying the configuration opens the session.
  const opened = nut.events.find((e) => e.name === 'SESSION_OPENED');
  assert(opened, 'applying the configuration opens an Open Protocol session');
  assert(opened!.transport?.protocol === 'Open Protocol', 'the session frame is Open Protocol');
  const handshake = opened!.transport!.detail;
  for (const mid of ['0001', '0002', '0060', '0005']) {
    assert(handshake.includes(`mid       ${mid}`), `the handshake includes MID ${mid}`);
  }
  assert(handshake.includes('STECHOQ NTR-01'), 'MID 0002 carries the controller name');
  assert(!handshake.includes('MISMATCH'), 'every handshake telegram is self-consistent');
  assert(nut.session() === 'SUBSCRIBED', 'the session reads as subscribed while online');

  // A cycle that lands inside both limits.
  nut.run('force-ok');
  assert(nut.state.phase === 'TIGHTENING', 'the cycle enters TIGHTENING');
  assert(nut.status === 'SIMULATING', 'a running cycle reports SIMULATING');
  assert(nut.actionState('start-tightening').active === true, 'Start Tightening reads as running mid-cycle');
  assert(nut.actionState('force-ng').disabled === true, 'a second cycle cannot be started mid-cycle');
  await sleep(1800);
  assert(nut.state.phase === 'OK', `Force OK lands inside both limits (got ${nut.state.phase})`);
  assert(nut.actionState('start-tightening').active !== true, 'the control clears when the cycle ends');

  const okResult = nut.events.find((e) => e.name === 'TIGHTENING_RESULT');
  assert(okResult, 'the cycle reports a result');
  const r = okResult!.payload;
  assert(r.tightening_status === 'OK', 'the payload reports OK');
  assert(r.torque_status === 'OK' && r.angle_status === 'OK', 'both limit statuses are OK');
  assert(r.cell_id === 3 && r.channel_id === 2, 'the configured cell and channel reach the payload');
  assert(r.pset_id === 7 && r.vin === 'JMP2026000123', 'pset and VIN reach the payload');
  assert(Number(r.torque) >= Number(r.torque_min) && Number(r.torque) <= Number(r.torque_max), 'the OK torque is inside its limits');
  assert(nut.state.curve.length > 1, 'the cycle records a torque ramp for the visualisation');

  // The MID 0061 telegram itself.
  const resultFrame = okResult!.transport!;
  assert(resultFrame.protocol === 'Open Protocol', 'the result is framed as Open Protocol');
  assert(resultFrame.live !== true, 'the telegram is generated, never claimed as sent');
  const detail = resultFrame.detail;
  assert(detail.includes('mid       0061'), 'the result telegram is MID 0061');
  assert(detail.includes('mid       0062'), 'the client acknowledges with MID 0062');
  assert(!detail.includes('MISMATCH'), 'the MID 0061 length and every field line up');
  assert(!detail.includes('TRAILING BYTES'), 'MID 0061 has no unaccounted bytes');
  assert(detail.includes('Tightening status') && detail.includes('(OK)'), 'the annotated view decodes the status');
  const torqueCenti = String(Math.round(Number(r.torque) * 100)).padStart(6, '0');
  assert(detail.includes(`Torque                       ${torqueCenti}`), `torque is carried x100 (expected ${torqueCenti})`);
  assert(detail.includes('<NUL>'), 'the raw line shows the terminator');
  assert(detail.includes('  0000  30'), 'the hex dump starts at offset 0000');

  // MID 0061 revision 1 is 231 bytes: 20 header + 211 data.
  const raw = detail.split('\n').find((l) => l.trim().startsWith('0231'));
  assert(raw, `the MID 0061 telegram declares 231 bytes (lines: ${detail.split('\n').slice(0, 3).join(' | ')})`);
  assert(
    MID_0061_FIELDS.reduce((sum, f) => sum + 2 + f.width, 20) === 231,
    'the field table itself adds up to 231 bytes',
  );

  // NG breaks a limit, and the failing limit is named.
  nut.run('force-ng');
  await sleep(1800);
  assert(nut.state.phase === 'NG', `Force NG breaks a limit (got ${nut.state.phase})`);
  const ng = nut.events.find((e) => e.name === 'TIGHTENING_RESULT')!.payload;
  assert(ng.tightening_status === 'NG', 'the payload reports NG');
  assert(
    ng.torque_status !== 'OK' || ng.angle_status !== 'OK',
    'an NG names which limit failed',
  );
  assert(nut.state.cycle === 2 && nut.state.okCount === 1 && nut.state.ngCount === 1, 'cycle counters track results');
  assert(nut.state.tighteningId === 2, 'the tightening id increments for every reported fastening');

  // The batch counts OK fastenings and completes at the configured size.
  const beforeBatch = nut.state.batchCounter;
  nut.run('force-ok');
  await sleep(1800);
  assert(nut.state.batchCounter === beforeBatch + 1 || nut.state.batchCounter === 0, 'an OK fastening advances the batch');
  const completed = nut.events.find((e) => e.name === 'BATCH_COMPLETED');
  assert(completed, 'the batch completes at the configured size');
  assert(nut.state.batchCounter === 0, 'the batch counter rolls over once complete');

  // A tool alarm is a MID 0071 telegram, not a silent failure.
  // Holding the trigger runs the fastening to the end; letting go early is NG.
  assert(nut.state.points.length > 2 && nut.state.points.every((p) => p.length === 2), 'the run is kept as angle/torque points');
  assert(nut.state.lastTelegram?.slice(4, 8) === '0061', 'the last MID 0061 is kept for the decoder');
  const prevRun = nut.state.points.length;
  nut.pressTrigger();
  assert(nut.state.phase === 'TIGHTENING' && nut.state.held, 'holding the trigger starts a fastening');
  assert(nut.state.prevPoints.length === prevRun, 'the previous run stays for comparison');
  await sleep(1800);
  assert(nut.state.phase === 'OK' || nut.state.phase === 'NG', 'the controller shuts off by itself at the end');
  nut.releaseTrigger();
  assert(!nut.state.held, 'letting go after the shut-off changes nothing');
  const idBefore = nut.state.tighteningId;
  nut.pressTrigger();
  await sleep(300);
  nut.releaseTrigger();
  assert(nut.state.phase === 'NG' && nut.state.torqueStatus === 'LOW', `letting go early is NG with torque LOW (got ${nut.state.phase} ${nut.state.torqueStatus})`);
  assert(nut.state.tighteningId === idBefore + 1, 'an early release is still reported as a fastening');
  assert(nut.events.some((e) => e.name === 'TRIGGER_RELEASED_EARLY'), 'the early release is logged');

  nut.run('trigger-error');
  assert(nut.state.phase === 'ERROR' && nut.status === 'ERROR', 'a tool alarm puts the device in ERROR');
  const alarm = nut.events[0];
  assert(alarm.name === 'DEVICE_ERROR', 'the alarm is logged');
  assert(alarm.transport!.detail.includes('mid       0071'), 'the alarm is reported as MID 0071');
  assert(alarm.transport!.detail.includes('Tool ready status'), 'the alarm telegram carries the tool ready flag');
  assert(!alarm.transport!.detail.includes('MISMATCH'), 'the alarm telegram is self-consistent');
  assert(String(alarm.payload.error_code).startsWith('E'), 'the alarm carries a controller error code');

  nut.run('start-tightening');
  await sleep(1800);
  assert(nut.state.phase !== 'ERROR', 'the controller runs again after an alarm');
  nut.run('reset');
  assert(nut.state.phase === 'READY' && nut.status === 'CONNECTED', 'reset clears the alarm');
  assert(nut.state.batchCounter === 0 && nut.state.tighteningId === 0, 'reset clears the batch and the tightening id');
  nut.clearTimers();

  // --- digital i/o ---
  const dio = new DigitalIoSimulator();
  dio.applyConfig({ channels: '4', transport: 'Modbus TCP' });
  assert(dio.state.inputs.length === 4 && dio.state.outputs.length === 4, 'channel count follows configuration');
  dio.toggle('DI', 1);
  assert(dio.state.inputs[1] === true, 'toggling an input flips exactly that channel');
  assert(dio.state.inputs.filter(Boolean).length === 1, 'no other channel moved');
  const change = dio.events[0];
  assert(change.name === 'DI_CHANGED', 'an input change emits DI_CHANGED');
  assert(change.summary === 'DI02 changed: OFF → ON', `the log line reads like the spec (got ${change.summary})`);
  assert(change.payload.channel === 'DI02' && change.payload.value === 1, 'the payload identifies the channel');
  assert(change.transport?.summary.includes('10002'), 'inputs map to the discrete-input table');
  assert(change.transport!.live !== true, 'a Modbus frame is generated, never claimed as sent');
  assert(dio.transmission.sent === 0, 'Modbus puts nothing on the network');
  const fc02 = dio.state.adu!;
  assert(fc02.fc === 2 && fc02.bytes.slice(-2).join() === '1,2', 'an input change frames the FC02 response with the packed inputs');
  assert(fc02.bytes[5] === fc02.bytes.length - 6, 'the MBAP length counts the unit id and the PDU');
  assert(dio.state.hits.DI[1] === 1 && dio.state.at.DI[1] !== null && dio.state.hits.DI[0] === 0, 'only the moved channel is counted');
  dio.toggle('DO', 2);
  assert(dio.events[0].transport?.summary.includes('FC05'), 'outputs map to a coil write');
  assert(
    dio.state.adu!.bytes.join() === [0, 2, 0, 0, 0, 6, 1, 5, 0, 2, 0xff, 0].join(),
    `a coil write is a byte-exact FC05 ADU (got ${dio.state.adu!.bytes})`,
  );
  assert(packBits([true, false, false, false, false, false, false, false, true]).join() === '1,1', 'bits pack LSB first, eight to a byte');
  assert(dio.stateRows().some((r) => r.label === 'Output Word' && r.value === '0x0004'), 'the output register word packs bit 2');
  dio.toggle('DI', 99);
  assert(dio.events[0].name === 'DO_CHANGED', 'an out-of-range channel is ignored');
  dio.set('DI', 3, true);
  dio.set('DI', 3, true);
  assert(dio.state.hits.DI[3] === 1, 'driving a channel to the level it already has changes nothing');
  dio.set('DI', 3, false);

  dio.applyConfig({ channels: '8' });
  assert(dio.state.inputs.length === 8 && dio.state.inputs[1] === true, 'growing the block keeps existing channel states');
  dio.run('all-outputs-off');
  assert(!dio.state.outputs.some(Boolean), 'all outputs drop to OFF');
  assert(dio.state.adu!.fc === 0x0f && dio.state.adu!.bytes.slice(8, 13).join() === '0,0,0,8,1', 'dropping every output is one FC15 for the whole block');
  assert(dio.state.hits.DO.length === 8, 'the per-channel counters follow the channel count');
  dio.run('pulse-output');
  assert(dio.state.outputs[0] === true, 'a pulse raises DO01');
  await sleep(900);
  assert(dio.state.outputs[0] === false, 'a pulse drops DO01 again');
  dio.applyConfig({ transport: 'MQTT' });
  dio.toggle('DI', 0);
  assert(dio.events[0].transport?.protocol === 'MQTT', 'the transport setting selects the frame builder');
  assert(dio.events[0].transport?.summary.includes('stechoq/rio/RIO-01/events'), 'MQTT event frame uses the configured topic prefix');
  assert(dio.meta.name === 'Remote I/O (Modbus)' && dio.meta.id === 'digital-io', 'Remote I/O keeps the digital-io id for old links');
  assert(!/IoT Node|ESP32|W5500/.test(`${dio.meta.name} ${dio.meta.tagline}`), 'Remote I/O is not presented as the IoT Node');
  assert(dio.configFields.find((f) => f.key === 'bridgeUrl')?.default === 'http://127.0.0.1:8205', 'the workspace looks for the bridge on 8205');
  assert(dio.transmission.sent === 0, 'MQTT is generated too');

  // --- digital i/o over REST really sends ---
  const rest = new DigitalIoSimulator();
  const posted: { url: string; body: Record<string, unknown> }[] = [];
  rest.sender = async (url, body) => {
    posted.push({ url, body: body as Record<string, unknown> });
    return accepted;
  };
  rest.applyConfig({ channels: '4', transport: 'REST', endpoint: 'http://localhost:8123/api/io/state' });
  assert(rest.restMode(), 'REST transport is recognised');
  assert(
    rest.configFields.find((f) => f.key === 'endpoint')?.visibleWhen?.equals === 'REST',
    'the endpoint field only shows for REST',
  );

  rest.toggle('DO', 2);
  await sleep(30);
  assert(posted.length === 1, 'a toggle on REST is really sent');
  assert(posted[0].url === 'http://localhost:8123/api/io/state', 'it goes to the configured endpoint');
  assert(
    JSON.stringify(Object.keys(posted[0].body)) ===
      JSON.stringify(['device_id', 'channel', 'direction', 'from', 'to', 'value', 'timestamp']),
    `the change payload carries the agreed keys (got ${Object.keys(posted[0].body)})`,
  );
  assert(posted[0].body.channel === 'DO03' && posted[0].body.value === 1, 'the toggled channel reaches the body');
  assert(rest.events[0].name === 'DO_CHANGED', 'a delivered change keeps its own event name');
  assert(rest.events[0].summary?.includes('201 Created'), 'the summary carries the response');
  assert(rest.events[0].transport?.live === true, 'the frame is marked as really sent');
  assert(rest.transmission.delivered === 1 && rest.transmission.failed === 0, 'the counters follow the response');

  // Clicks must never be dropped, even while another request is in flight.
  let releaseIo: (() => void) | null = null;
  rest.sender = () =>
    new Promise((resolve) => {
      releaseIo = () => resolve(accepted);
    });
  rest.toggle('DI', 0);
  rest.toggle('DI', 1);
  await sleep(20);
  assert(rest.transmission.sent === 3, 'a second toggle is not coalesced away');
  assert(rest.transmission.skipped === 0, 'nothing was skipped');
  releaseIo!();
  await sleep(30);

  // A rejected change says so instead of looking like a success.
  rest.sender = async () => rejected;
  rest.toggle('DO', 0);
  await sleep(30);
  assert(rest.events[0].name === 'IO_SEND_FAILED', 'a rejected change is logged as a failure');
  assert(rest.transmission.failed === 1, 'the failure is counted');
  assert(rest.state.outputs[0] === true, 'the channel still moved — the module changed, the report did not land');

  rest.run('reset');
  assert(rest.transmission.sent === 0 && rest.transmission.failed === 0, 'reset clears the transmission record');
  rest.clearTimers();

  // --- shared engine behaviour ---
  const probe = new DigitalIoSimulator();
  probe.applyConfig({});
  let notifications = 0;
  const off = probe.subscribe(() => notifications++);
  probe.toggle('DO', 0);
  assert(notifications > 0, 'subscribers are notified on state change');
  off();
  const before = notifications;
  probe.toggle('DO', 1);
  assert(notifications === before, 'unsubscribing stops notifications');
  probe.clearEvents();
  assert(probe.events.length === 0, 'the event log can be cleared');

  const spinner = new RfidReaderSimulator();
  spinner.applyConfig({ interval: 500 });
  spinner.run('pass');
  spinner.clearTimers();
  const parked = spinner.transmission.sent;
  await sleep(450);
  assert(spinner.transmission.sent === parked, 'clearTimers stops every device timer');

  // --- plc: one session per browser, and it survives the session expiring ---
  assert(parseRegister(' d 11 ') === 'D11' && parseRegister('w1a') === 'W1A' && parseRegister('m16000') === 'M16000', 'register addresses parse');
  assert(parseRegister('x1f') === 'X1F' && parseRegister('D1A') === null && parseRegister('Q5') === null, 'hex devices count in hex, decimal ones refuse hex digits');
  let bridge = { session: 'B', mode: 'online', mcPort: 8213, mcHost: 'plc.example.test', clients: ['10.0.0.9:5000'],
    registers: <Record<string, unknown>>{ D11: { value: 3, reads: 1, writes: 0, lastRead: null, lastWrite: null } },
    seq: 1, log: [] as unknown[] };
  const sessionAsks: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      sessionAsks.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(bridge), { status: 201 });
    }
    return url.includes(`/sessions/${bridge.session}/`)
      ? new Response(JSON.stringify(bridge))
      : new Response('{"error":"session expired"}', { status: 404 });
  }) as typeof fetch;
  const pushed: { url: string; body: unknown }[] = [];
  const plc = new McPlcSimulator();
  plc.sender = async (url, body) => (pushed.push({ url, body }), accepted);
  plc.applyConfig({});
  await sleep(50);
  assert(sessionAsks.length === 1 && plc.endpoint() === 'plc.example.test:8213', 'opening the workspace opens a session and shows its endpoint');
  assert(plc.state.registers.D11?.value === 3 && plc.status === 'SIMULATING', 'the view adopts the session memory');
  bridge = { ...bridge, seq: 2, log: [{ seq: 2, at: '', op: 'read', client: '10.0.0.9:5000', device: 'D11', count: 1, values: [3], end: 0, req: '50 00', res: 'D0 00' }] };
  await sleep(600);
  assert(plc.events.some((e) => e.name === 'MC_READ' && e.transport?.live), 'a client read becomes a live MC event');
  plc.setRegister('D61', 70000);
  const last = () => pushed[pushed.length - 1];
  assert(plc.state.registers.D61.value === 4464 && JSON.stringify(last().body) === '{"D61":4464}', 'edits wrap to int16 and are pushed');
  assert(last().url.endsWith('/sessions/B/registers'), 'edits go to this browser\'s own session');
  bridge = { ...bridge, session: 'C', registers: {}, seq: 0, log: [] }; // B expired
  await sleep(1300);
  assert(JSON.stringify(sessionAsks[sessionAsks.length - 1]) === '{"port":8213}', 'a lost session asks for its old port back');
  assert(JSON.stringify(last().body) === '{"D11":3,"D61":4464}', 'a new session gets the registers back');
  plc.clearTimers();
  globalThis.fetch = realFetch;

  // --- wire builders ---
  const framed = withResponse(httpPost('http://x.test/y', { a: 1 }), rejected);
  assert(framed.summary.includes('422 Unprocessable Entity'), 'a framed response states its status');
  assert(framed.response?.ok === false, 'a framed response keeps its verdict');
  const frame = httpPost('http://example.test:8080/api/x?y=1', { a: 1 });
  assert(frame.detail.includes('POST /api/x?y=1 HTTP/1.1'), 'the request line uses the endpoint path');
  assert(frame.detail.includes('Host: example.test:8080'), 'the Host header uses the endpoint host');
  assert(httpPost('/relative/path', {}).detail.includes('POST /relative/path'), 'a bare path is still framed');
  assert(/^E2806894[0-9A-F]{16}$/.test(randomEpc()), 'generated EPCs are 24 hex characters');


  // --- iot node: firmware functions ---
  const example = buildPayload({
    epoch: Date.UTC(2026, 11, 10, 8, 15, 30) / 1000,
    temp10: tenths(29.5),
    hum10: tenths(61.2),
    digMask: 0b1,
    digWidth: 11,
    an: [0, 0, 0, 0],
    qMask: 0b1,
    seq: 1024,
  });
  assert(
    example ===
      '{"timestamp":"2026-12-10T08:15:30Z","env":{"temp":29.5,"hum":61.2},"dig_in":[1,0,0,0,0,0,0,0,0,0,0],"an_in":[0,0,0,0],"q":[1,0,0,0],"seq":1024}',
    `the telemetry line is byte-identical to the firmware's (got ${example})`,
  );
  assert(epochToIso8601(951782400) === '2000-02-29T00:00:00Z' && epochToIso8601(946684800) === '2000-01-01T00:00:00Z', 'epochToISO8601 handles leap days');
  assert(tenths(2.3) === 23 && tenths(29.56) === 295 && tenths(-12.34) === -123, 'tenths truncate in float32 like (int16_t)(v * 10.0f)');
  assert(buildPayload({ epoch: 0, temp10: 0, hum10: 0, digMask: 0b1 << 18, digWidth: 19, an: [1, 2, 3, 4], qMask: 0b1010, seq: 7 }).includes('"dig_in":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1],"an_in":[1,2,3,4],"q":[0,1,0,1]'), 'dig_in has 19 entries with the expansion');

  const rules = parseRules(['Q1:OR:I1,I2', 'Q2:AND:I3,I4', 'Q3:NOT:I5,I6', 'Q4:OFF:I1']);
  const bit = (...ins: number[]) => ins.reduce((m, i) => m | (1 << (i - 1)), 0);
  const truth: [number, number, number][] = [
    [0, 0, 0], [bit(1), 0, 1], [bit(2), 0, 1], [bit(1, 2), 0, 1],
    [bit(3), 1, 0], [bit(4), 1, 0], [bit(3, 4), 1, 1],
    [0, 2, 1], [bit(5), 2, 0], [bit(6), 2, 1], [bit(5, 6), 2, 0],
    [bit(1, 2, 3, 4, 5, 6), 3, 0],
  ];
  for (const [mask, q, want] of truth) assert(evalOutput(rules[q], mask) === want, `rule Q${q + 1} on mask ${mask.toString(2)} gives ${want}`);
  assert(parseRules(['Q1:OR:'])[0].logic === 'OR' && evalOutput(parseRules(['Q1:OR:'])[0], 0x7ffff) === 0, 'an empty input list is 0');
  assert(parseRules(['Q1:or:I1'])[0].logic === 'OFF', 'logic is case-sensitive: "or" is OFF');
  assert(parseRules(['Q2:OR:I1', 'Q2:AND:I2,I3'])[1].logic === 'AND', 'a later rule for the same output wins');
  assert(parseRules(['Q5:OR:I1', 'q1:OR:I1']).every((r) => r.logic === 'OFF'), 'Q5 and a lower-case q are ignored');
  assert(parseRules(['Q1:OR:I0,I20,I19,I3'])[0].inputs.join() === '19,3', 'inputs outside 1..19 are dropped');

  assert(voltageToPwm(0) === 0 && voltageToPwm(0.015) === 0, 'analog: at or below 15 mV is 0');
  assert(voltageToPwm(1.65) === 127, `analog: 1.65 V is 127 (got ${voltageToPwm(1.65)})`);
  assert(voltageToPwm(3.3) === 255 && voltageToPwm(4.0) === 255, 'analog: 3.3 V and above is 255');

  const server = JSON.stringify({ ack_seq: 42, status: 'ok', duplicate: false });
  assert(parseAck(server, 42), 'the practice server ACK is accepted');
  assert(!parseAck(server, 41), 'an ACK for another seq is not');
  assert(!parseAck('{ "ack_seq":42,"status":"ok"}', 42), 'a space before ack_seq breaks the firmware parser');
  assert(!parseAck('{"status":"ok","ack_seq":42}', 42), 'status before ack_seq is not an ACK');
  assert(!parseAck('{"ack_seq":42,"status":"okay"}', 42) && !parseAck('{"ack_seq":42,"status":"error"}', 42), 'only status "ok" counts');

  const cfgDefaults = loadConfig('{}').config;
  assert(
    cfgDefaults.boxID === 0 && cfgDefaults.mode === 'wifi' && cfgDefaults.priority === 'wifi' && cfgDefaults.transport.type === 'tcp' &&
      cfgDefaults.transport.port === 8080 && cfgDefaults.transport.path === '/' && cfgDefaults.dhcp && cfgDefaults.addonType === 'none',
    'empty fields take the firmware defaults',
  );
  assert(loadConfig('{"device":{"boxID":"1"}}').config.boxID === 0, 'a wrong-typed field falls back to its default');
  const missing = loadConfig(null);
  assert(!missing.fromFile && missing.config.mode === 'ethernet' && missing.notes[0].code === 'missing', 'no config.json runs applyDefaultConfig (ethernet)');
  assert(loadConfig('{oops').notes[0].code === 'parse-error' && !loadConfig('{oops').fromFile, 'an unreadable file runs the defaults');
  const norm = (doc: object) => loadConfig(JSON.stringify(doc));
  const n1 = norm({ network: { mode: 'lte' } });
  assert(n1.config.mode === 'ethernet' && n1.notes.some((n) => n.code === 'mode-unknown'), 'an unknown network.mode becomes ethernet');
  const n2 = norm({ network: { mode: 'wifi', priority: 'lte' } });
  assert(n2.config.priority === 'ethernet' && n2.notes.some((n) => n.code === 'priority-unknown'), 'an unknown priority becomes ethernet');
  const n3 = norm({ network: { mode: 'wifi' }, transport: { type: 'udp' } });
  assert(n3.config.transport.type === 'tcp' && n3.notes.some((n) => n.code === 'transport-unknown'), 'an unknown transport becomes tcp');
  const n4 = norm({ network: { mode: 'gsm' }, addon: { type: 'gsm' }, transport: { type: 'ws' } });
  assert(n4.config.transport.type === 'tcp' && n4.notes.some((n) => n.code === 'gsm-no-ws'), 'ws on gsm becomes tcp');
  const n5 = norm({ network: { mode: 'ethernet' }, transport: { type: 'ws' } });
  assert(n5.config.transport.type === 'tcp' && n5.notes.some((n) => n.code === 'ws-needs-wifi'), 'ws outside wifi mode becomes tcp');
  const n6 = norm({ network: { mode: 'gsm' }, addon: { type: 'none' } });
  assert(n6.config.mode === 'wifi' && n6.notes.some((n) => n.code === 'gsm-needs-addon'), 'gsm without the gsm add-on becomes wifi');
  assert((n6.doc.network as Record<string, unknown>).mode === 'wifi', 'the fix is written back into config.json');
  assert(norm({ network: { mode: 'WiFi', priority: 'WIFI' }, transport: { type: 'WS' } }).notes.length === 0, 'values compare case-insensitively');
  const ssl = norm({ network: { mode: 'wifi' }, transport: { ssl: true } });
  assert(ssl.notes.some((n) => n.code === 'ssl-ignored') && !('network' in ssl.doc && (ssl.doc.network as Record<string, unknown>).priority), 'ssl:true is only warned about, not rewritten');

  const hybrid = norm({ network: { mode: 'hybrid', priority: 'wifi' }, wifi: { ssid: 'lab' } }).config;
  assert(activeInterface(hybrid, { lan: true, wifi: true, gsm: false }) === 'wifi', 'hybrid uses the priority interface');
  assert(activeInterface(hybrid, { lan: true, wifi: false, gsm: false }) === 'eth', 'and falls over when it drops');
  assert(activeInterface({ ...hybrid, wifi: { ssid: '', password: '' } }, { lan: false, wifi: true, gsm: false }) === null, 'Wi-Fi without an SSID never joins');

  assert(backoffSequence(8).join() === '1000,2000,4000,8000,16000,32000,60000,60000', 'retry waits double from 1 s to a 60 s cap');
  assert(resolveSeq(0, 0, null) === 1, 'a blank node starts at seq 1');
  assert(resolveSeq(40, 12, null) === 40 && resolveSeq(0, 12, null) === 13, 'seq resumes from seq.dat or the queue');
  assert(resolveSeq(0, 0, Date.UTC(2026, 11, 10) / 1000) === Date.UTC(2026, 11, 10) / 60000, 'with a sane RTC, seq is at least the minutes since 1970');

  // --- iot node: the running engine, on a fake clock and a fake bridge ---
  let clockMs = Date.UTC(2026, 11, 10, 1, 0, 0);
  const node = new IotNodeSimulator();
  const store = memoryStore();
  store.set('shs.iot.config', JSON.stringify({
    device: { boxID: 1 }, network: { mode: 'ethernet', priority: 'ethernet' },
    transport: { type: 'tcp', host: '127.0.0.1', port: 5001, path: '/' },
    rules: ['Q1:OR:I1,I2', 'Q2:AND:I3,I4', 'Q3:OFF:', 'Q4:OFF:'],
  }));
  node.store = store;
  node.clock = () => clockMs;
  const sent: SendRequest[] = [];
  let reply: (req: SendRequest) => SendResult = (req) => ({ written: true, responses: [JSON.stringify({ ack_seq: req.seq, status: 'ok', duplicate: false })], error: '', wire: '', elapsedMs: 3 });
  node.bridge = { send: async (_url, req) => (sent.push(req), reply(req)), health: async () => true };
  node.applyConfig({ rtcClock: 'utc' });
  node.halt();
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += 50) {
      clockMs += 50;
      node.tick(clockMs);
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  await run(3000); // boot
  const firstSeq = node.state.nextSeq;
  assert(firstSeq === Date.UTC(2026, 11, 10, 1, 0, 0) / 60000, `a fresh node takes the RTC floor as its first seq (got ${firstSeq})`);
  assert(store.get('shs.iot.seq') === String(firstSeq + 32), 'seq.dat reserves a block of 32 ahead');

  node.setInput(0, true);
  await run(300);
  node.setInput(0, false);
  await run(1000);
  assert(node.state.log.length === 0 && sent.length === 0, 'a press shorter than the 500 ms debounce is not seen');

  node.setInput(0, true);
  await run(900);
  assert(sent.length === 1, `holding I1 past the debounce sends one message (sent ${sent.length})`);
  const on = JSON.parse(sent[0].json);
  assert(on.dig_in[0] === 1 && on.q[0] === 1 && on.q[1] === 0 && on.seq === firstSeq, 'it carries I1 ON and Q1 from the rules');
  assert(node.state.queue.length === 0 && node.state.lastAckedSeq === firstSeq, 'the ACK empties the queue');
  node.setInput(0, false);
  await run(900);
  assert(sent.length === 2 && JSON.parse(sent[1].json).dig_in[0] === 0 && JSON.parse(sent[1].json).seq === firstSeq + 1, 'the release is the next message, with the next seq');

  node.setInput(2, true);
  await run(200);
  node.setInput(3, true);
  await run(1000);
  const both = JSON.parse(sent[sent.length - 1].json);
  assert(both.dig_in[2] === 1 && both.dig_in[3] === 1 && both.q[1] === 1, 'changes inside one settle window merge into one message; Q2 = I3 AND I4');
  node.setInput(2, false);
  node.setInput(3, false);
  await run(1000);

  // A silent server: three 20 s attempts per round, then the back-off doubles.
  const waits: number[] = [];
  reply = () => ({ written: true, responses: [], error: '', wire: '', elapsedMs: 3000 });
  node.setTimeScale(60);
  const eventsBefore = node.events.length;
  const queued = node.state.nextSeq; // the seq Send now is about to take
  node.run('send-now');
  await run(12_000);
  for (const e of node.events.slice(0, node.events.length - eventsBefore)) if (e.name === 'BACKOFF') waits.unshift(Number(e.payload.wait_ms));
  assert(waits.slice(0, 5).join() === '1000,2000,4000,8000,16000', `failed rounds back off 1, 2, 4, 8, 16 s (got ${waits})`);
  assert(node.state.queue.some((q) => q.seq === queued), 'the unacknowledged message stays queued');
  const attempts = node.state.log.filter((l) => l.seq === queued);
  assert(attempts.length >= 9 && [...attempts].reverse().slice(0, 6).map((l) => l.attempt).join() === '1,2,3,1,2,3', 'each round makes three attempts');

  // The network drops: messages queue; after 30 s ERR blinks 3; back up, they drain in order.
  reply = (req) => ({ written: true, responses: [JSON.stringify({ ack_seq: req.seq, status: 'ok' })], error: '', wire: '', elapsedMs: 2 });
  await run(3000);
  assert(node.state.queue.length === 0, 'the server answering again drains the queue');
  node.setLink('lan', false);
  const sentBeforeUnplug = sent.length;
  for (let i = 0; i < 3; i++) {
    node.run('send-now');
    await run(200);
  }
  await run(1000);
  assert(sent.length === sentBeforeUnplug && node.state.queue.length === 3, 'with the cable out nothing is sent and the queue grows');
  assert(node.errBlinks() === 3 && node.runLed() === 'wait', 'after 30 s without network ERR blinks 3 times and RUN stays on');
  node.setLink('lan', true);
  await run(4000);
  const drained = sent.slice(sentBeforeUnplug).map((r) => r.seq);
  assert(node.state.queue.length === 0 && drained.join() === [...drained].sort((a, b) => a - b).join(), `the queue drains in seq order (${drained})`);
  assert(node.errBlinks() === 0 && node.runLed() === 'cloud', 'and the LEDs recover');

  node.setFault('ads', true);
  node.run('send-now');
  await run(500);
  assert(JSON.parse(sent[sent.length - 1].json).an_in.join() === '0,0,0,0' && node.errBlinks() === 1, 'a failing ADS sends 0 and ERR blinks once');
  node.setFault('ads', false);

  // Recreated from what is stored: seq carries on (seq.dat), never repeats.
  const lastSeq = node.state.nextSeq - 1;
  node.halt();
  const again = new IotNodeSimulator();
  again.store = store;
  again.clock = () => clockMs;
  again.bridge = node.bridge;
  again.applyConfig({ rtcClock: 'utc' });
  again.halt();
  assert(again.state.nextSeq > lastSeq, `seq continues after a reload (${lastSeq} → ${again.state.nextSeq})`);
  assert(evalOutput(again.state.rules[0], 1) === 1, 'config.json is read back from storage');
  void FW;

  await cameraCheck();
  console.log('engine self-check passed');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  // Rethrow: the unhandled rejection is what gives node a non-zero exit code
  // without pulling in @types/node just to call process.exit.
  throw err;
});

/** Camera: the sidecar, scoring against it, the 2×2 table and the exports. */
async function cameraCheck() {
  // Sidecar format and loader.
  const demo = parseSidecar(JSON.stringify(DEMO_SIDECAR));
  assert(demo.errors.length === 0 && demo.sidecar.segments.length === 6, 'the demo sidecar reads back without errors');
  assert(demo.sidecar.segments[demo.sidecar.segments.length - 1].to === DEMO_DURATION_S, 'the demo sidecar covers the whole clip');
  assert(demo.sidecar.segments.map((x) => x.label).join() === 'OK,OK,NG,OK,NG,OK', 'the demo has two NG dollies');
  const sc = parseSidecar('{"segments":[{"from":2.5,"to":5,"label":"NG"},{"from":0,"to":2.5,"label":"OK","classes":["roda"]}]}');
  assert(sc.errors.length === 0 && sc.sidecar.segments[0].from === 0 && sc.sidecar.segments[1].classes.length === 0, 'segments are sorted; classes are optional');
  assert(keyAt(sc.sidecar, 0)?.label === 'OK' && keyAt(sc.sidecar, 2.4999)?.label === 'OK', '"from" is inclusive');
  assert(keyAt(sc.sidecar, 2.5)?.label === 'NG' && keyAt(sc.sidecar, 5) === null && keyAt(sc.sidecar, null) === null, '"to" is exclusive; outside or without a time there is no key');
  assert(parseSidecar('{oops').errors[0].startsWith('not valid JSON'), 'a broken file says so');
  assert(parseSidecar('{"segs":[]}').errors[0].includes('segments'), 'segments are required');
  const mixed = parseSidecar({ segments: [{ from: 0, to: 1, label: 'ok' }, { from: 2, to: 1, label: 'OK' }, { from: 0, to: 2, label: 'NG', classes: 'roda' }, { from: 1, to: 3, label: 'OK' }] });
  assert(mixed.errors.length === 3 && mixed.sidecar.segments.length === 1, `a bad label, a backwards range and classes that are not a list are dropped (${mixed.errors})`);
  const overlap = parseSidecar({ segments: [{ from: 0, to: 2, label: 'OK' }, { from: 1, to: 3, label: 'NG' }] });
  assert(overlap.errors.length === 1 && overlap.sidecar.segments.length === 1, 'overlapping segments keep the first');

  // The 2×2 table.
  const mk = (id: number, key: 'OK' | 'NG' | null, result: 'OK' | 'NG', confidence = 0.8): ScoredResult => ({
    id,
    receivedAt: '2026-12-10T08:15:30.000Z',
    videoTime: key === null ? null : id,
    key,
    body: { camera: 'CAM-01', frame_id: id, timestamp: '2026-12-10T08:15:30Z', result, detections: [{ class: 'roda', confidence, box: [1, 2, 3, 4] }] },
  });
  const rs = [mk(1, 'OK', 'OK'), mk(2, 'OK', 'OK'), mk(3, 'OK', 'NG'), mk(4, 'NG', 'NG'), mk(5, 'NG', 'OK'), mk(6, 'NG', 'OK'), mk(7, null, 'NG')];
  const t = tally(rs);
  assert(t.inspected === 7 && t.ok === 4 && t.ng === 3, 'inspected, OK and NG count every result');
  assert(t.okOk === 2 && t.falseAlarm === 1 && t.missed === 2 && t.ngNg === 1 && t.unkeyed === 1, `the 2×2 table (${JSON.stringify(t)})`);
  assert(summaryCsv(t) === 'key \\ result,OK,NG\r\nOK,2,1\r\nNG,2,1\r\nno key,1,\r\n', 'the 2×2 CSV');
  const lines = resultsCsv(rs).trim().split('\r\n');
  assert(lines.length === 8 && lines[0] === 'received_at,video_time,key,result,confidence,frame_id,camera,classes', 'one CSV row per result');
  assert(lines[3] === '2026-12-10T08:15:30.000Z,3.000,OK,NG,0.8,3,CAM-01,roda' && lines[7].includes(',,NG,'), 'a row: video time, key, result, confidence');
  const quoted = resultsCsv([{ ...mk(1, 'OK', 'OK'), body: { ...mk(1, 'OK', 'OK').body, camera: 'CAM "A", 1' } }]);
  assert(quoted.includes('"CAM ""A"", 1"'), 'CSV cells are quoted');
  const js = JSON.parse(resultsJson(rs));
  assert(js.summary.missed_defects === 2 && js.summary.false_alarms === 1 && js.results.length === 7 && js.results[0].confidence === 0.8, 'the JSON export');

  // The device scores what the bridge hands over, against the loaded key.
  const cam = new CameraSimulator();
  cam.fetchPoll = async () => null;
  const body = (frame: number, result: 'OK' | 'NG') => ({ camera: 'CAM-01', frame_id: frame, timestamp: '2026-12-10T08:15:30Z', result, detections: [] });
  const poll = (results: Poll['results'], extra: Partial<Poll> = {}): Poll => ({ instanceId: 'a', mode: 'stream', clients: 1, datasetDir: '/tmp/dataset', results, ...extra });
  cam.ingest(
    poll([
      { id: 1, received_at: 'x', video_time: 1.0, ok: true, body: body(1, 'OK') }, // dolly 1 OK → OK
      { id: 2, received_at: 'x', video_time: 9.0, ok: true, body: body(2, 'OK') }, // dolly 3 NG → missed
      { id: 3, received_at: 'x', video_time: 13.0, ok: true, body: body(3, 'NG') }, // dolly 4 OK → false alarm
      { id: 4, received_at: 'x', video_time: 17.5, ok: true, body: body(4, 'NG') }, // dolly 5 NG → NG
      { id: 5, received_at: 'x', video_time: 30, ok: true, body: body(5, 'OK') }, // past the end → no key
      { id: 6, received_at: 'x', video_time: 2, ok: false, errors: ['"result" must be "OK" or "NG"'], body: {} },
    ]),
  );
  let ct = tally(cam.state.results);
  assert(cam.state.bridge === 'up' && cam.state.clients === 1 && ct.inspected === 5 && cam.state.rejected === 1, 'results land; the refused one is counted apart');
  assert(ct.okOk === 1 && ct.missed === 1 && ct.falseAlarm === 1 && ct.ngNg === 1 && ct.unkeyed === 1, `results are scored by the demo key (${JSON.stringify(ct)})`);
  cam.ingest(poll([{ id: 4, received_at: 'x', video_time: 17.5, ok: true, body: body(4, 'NG') }]));
  assert(cam.state.results.length === 5, 'a result is taken once');
  cam.ingest(poll([{ id: 1, received_at: 'x', video_time: 1, ok: true, body: body(9, 'OK') }], { instanceId: 'b' }));
  assert(cam.state.results.length === 6, 'a restarted bridge counts from 1 again');
  cam.loadSidecar('none.json', '{"segments":[]}');
  cam.ingest(poll([{ id: 2, received_at: 'x', video_time: 1, ok: true, body: body(10, 'NG') }], { instanceId: 'b' }));
  assert(cam.state.results[cam.state.results.length - 1].key === null, 'a video without a key scores nothing');
  cam.ingest(poll([{ id: 3, received_at: 'x', video_time: null, ok: true, body: body(11, 'NG') }], { instanceId: 'b', mode: 'results-only' }));
  ct = tally(cam.state.results);
  assert(cam.state.mode === 'results-only' && cam.state.results[cam.state.results.length - 1].key === null, 'results-only: counted, never keyed');
  cam.applyConfig({});
  cam.run('clear-results');
  assert(cam.state.results.length === 0 && cam.state.rejected === 0, 'clear-results empties the dashboard');
  cam.halt();
}
