import type { Translate } from '../lib/i18n';
import type { TourStep } from './tour';

/** The tour of each workspace: what is where, and what to do with it. */
export function tourSteps(id: string, name: string, t: Translate): TourStep[] {
  const s = (target: string, key: string, title: string, body: string): TourStep => ({
    target,
    title: t(`tour.${key}.t`, title),
    body: t(`tour.${key}.b`, body),
  });

  const intro = s(
    '.ws-head',
    'intro',
    'Welcome',
    'A one-minute tour of this simulator. Skip it any time with Esc, and replay it later from the Tour button up here.',
  );
  intro.title = `${intro.title} — ${name}`;

  const outro = [
    s(
      '.device-switcher',
      'switch',
      'Switch devices',
      'Every simulator is one click away, and each keeps its state while you look at another.',
    ),
    s('[data-tour="events"]', 'events', 'Event stream', 'Every action the device takes lands here. Click a row to pin it and read its payload.'),
    s('[data-tour="comm"]', 'comm', 'Communication log', 'Only the events that put traffic on the wire, with the protocol frame behind each one.'),
  ];

  const device: Record<string, TourStep[]> = {
    'rfid-handheld': [
      s(
        '.hh-device',
        'hh.device',
        'The handheld',
        'An MC3300 running the WMS RFID Suite app, screen for screen. Tap the app as you would on the device — the API address lives on its own Pengaturan screen.',
      ),
      s('.k.scan', 'hh.key', 'The yellow key', 'Hold it (or the space bar) to scan: every tag in range is read. Release it and the batch is sent to your API.'),
      s(
        '.hh-bench-area',
        'hh.bench',
        'The tag bench',
        'Drag tags in and out of the beam. The beam follows the reader power set in the app; nearer tags read more often and stronger.',
      ),
      s('.hh-tray', 'hh.tray', 'Add tags', 'Paste one or more EPCs, add five random ones, or clear the bench.'),
      s('[data-tour="send"]', 'send', 'Send result', 'The real answer from your endpoint — status, message and time. A failure here is a real failure.'),
    ],
    'rfid-reader': [
      s('.gt-config', 'gt.config', 'Gate settings', 'Reader ID, antenna, report interval and the endpoint every report is posted to. Edit opens the full form.'),
      s(
        '.gt-stage',
        'gt.stage',
        'The portal',
        'Eight antennas — three each side, two overhead. A forklift carries a stack of RR through, one pass per load.',
      ),
      s('.gt-hud', 'gt.hud', 'Drive a pass', 'Send the forklift through or stop it, and choose how often the gate reports: every 7, 3 or 1 s.'),
      s('.gt-side > :first-child', 'gt.load', 'The load', 'The EPCs on the forks, one per line. Edit them or randomise; a change loads the next forklift.'),
      s(
        '.gt-main > :last-child',
        'gt.timeline',
        'Report timeline',
        'Each POST as it went out, new tags against repeats — the deduplication your consumer has to do.',
      ),
      s('[data-tour="send"]', 'send', 'Send result', 'The real answer from your endpoint — status, message and time. A failure here is a real failure.'),
    ],
    nutrunner: [
      s(
        '.nr-status',
        'nr.status',
        'Controller and Pset',
        'The controller address, its Open Protocol session and the Pset limits. Settings opens the full configuration.',
      ),
      s(
        '.nr-stage-box',
        'nr.station',
        'The station',
        'A CVI3-style controller, the tool on its balancer, and a workpiece with one bolt per fastening in the batch.',
      ),
      s('.nr-hold', 'nr.hold', 'Hold the trigger', 'Hold this button or the space bar to run a fastening. Let go early and it ends NG with torque LOW.'),
      s('.nr-curve', 'nr.curve', 'Tightening curve', 'Torque over angle, drawn live inside the acceptance window, with the previous curve behind it.'),
      s('.nr-lower', 'nr.lower', 'Results and telegram', 'The last fastenings, and the latest MID 0061 split field by field — generated for inspection, not sent.'),
    ],
    'digital-io': [
      s('.dio-status', 'io.status', 'Module and transport', 'Switch between Modbus TCP, REST and MQTT, and between 4, 8 and 16 channels, right here.'),
      s(
        '.dio-guide',
        'io.guide',
        'Connection guide',
        'How to start the Remote I/O bridge, and the host, port and topics a Modbus master or MQTT client connects to. It opens by itself while the bridge is missing.',
      ),
      s(
        '.dio-stage-box',
        'io.box',
        'The remote I/O',
        'A Modbus TCP remote I/O with sensors on its inputs and loads on its outputs. Click a device to switch its channel; push buttons act while held.',
      ),
      s('.dio-strip', 'io.strip', 'Quick actions', 'Randomise the inputs, pulse DO01, drop every output, or reset the module.'),
      s('.dio-pi', 'io.pi', 'Process image', 'Both Modbus bit tables with their words, and the last frame byte by byte. Click a bit to flip it.'),
      s('.dio-tables', 'io.tables', 'Channels', 'Address, field device, your own comment, state and change count for every channel.'),
    ],
    'iot-node': [
      s('.iot-status', 'iot.status', 'Where it sends', 'Box ID, transport and server, and the active network — all from config.json. The bridge chip shows whether messages can leave this computer.'),
      s(
        '.iot-stage-box',
        'iot.node',
        'The node and its field',
        'Click a sensor on I1–I11 to switch it, or hold the push button on I1; an input counts after half a second stable, as the firmware debounces 500 ms. Q1–Q4 cannot be clicked — only the rules in config.json move them.',
      ),
      s(
        '.iot-strip',
        'iot.strip',
        'Send now and speed up',
        'Send now queues a message at once; ×60 makes the 15-minute timer, the ACK waits and the back-off pass faster. Both are practice aids, and a red badge says so.',
      ),
      s(
        '.iot-delivery',
        'iot.delivery',
        'Delivery',
        'Every message keeps its seq and stays queued until the server ACKs it: three attempts, then a back-off of 1, 2, 4 … 60 s.',
      ),
      s('.iot-network', 'iot.net', 'Network and LEDs', 'Pull the LAN cable or drop Wi-Fi: RUN stays lit, and after 30 s ERR blinks three times. Plug it back and the queue drains in order.'),
      s('.iot-faults', 'iot.faults', 'Faults', 'A silent server, a failing DHT22, ADS, SD card or RTC, a lost STM32 link — each behaves as the firmware does.'),
      s(
        '.iot-config',
        'iot.config',
        'config.json',
        'This replaces the BLE app. Import the file from a node or export this one: it is the same format. Fields the firmware would fix are fixed here too, with the reason.',
      ),
      s('.iot-analog', 'iot.analog', 'Analog and DHT22', 'Drive A1–A4 with a constant, a wave, noise, a step or a drift; an_in is the firmware’s 0–255 value. Set the temperature and humidity.'),
      s('.iot-log', 'iot.log', 'Send log', 'Each attempt with its seq, transport, send and ACK time, result, and the payload to copy.'),
      s('.iot-guide', 'iot.guide', 'Practice server', 'Settings and the command for Server-IoT-Node per transport — for MQTT, with the ACK topic the firmware listens on.'),
    ],
    camera: [
      s('.cam-status', 'cam.status', 'Source and stream', 'Which video plays, at what size and rate, and how many programs read the stream. A chip says it is a video, not a live camera.'),
      s(
        '.cam-view',
        'cam.view',
        'What the program sees',
        'This canvas is exactly the frame the bridge streams. The bar under it is the answer key: green OK, red NG. Play, pause, step one frame, loop or change the speed.',
      ),
      s(
        '.cam-dash',
        'cam.dash',
        'Dashboard',
        'Every result your program POSTs, scored against the key at that moment: missed defects, false alarms and the 2×2 table. The stack light and buzzer follow the last verdict.',
      ),
      s('.cam-source', 'cam.source', 'Video and key', 'The demo clip, or your own video with its sidecar JSON — the file that says which seconds are OK and which are NG.'),
      s('.cam-streampanel', 'cam.stream', 'Stream and conditions', '1280×720 or 640×480 at up to 30 fps; darken, blur, add noise or shift the view to test your model.'),
      s('.cam-dataset', 'cam.dataset', 'Dataset', 'Save the frame being streamed into dataset/latih or dataset/validasi under a label, numbered automatically.'),
      s('.cam-results', 'cam.results', 'Results', 'Each verdict with its video time, key, confidence and frame; export them as CSV or JSON.'),
      s('.cam-guide', 'cam.guide', 'Connect your program', 'The source line for OpenCV, the result format, an example program, and --results-only for a real webcam.'),
    ],
    amr: [
      s('.amr-status', 'amr.status', 'Robot at a glance', 'State, battery and simulated time. A red chip appears when time runs faster than real; the yellow one says the interface is provisional.'),
      s(
        '.amr-floor',
        'amr.floor',
        'The floor',
        'The solid robot is where it really is, the dashed one where it believes it is. Red dots are LiDAR returns; the red and orange boxes ahead are its stop and slow fields. Pick a tool, then click or drag on the map.',
      ),
      s('.amr-robot', 'amr.robot', 'The robot', 'The e-stop on its body, docking, the trolley hook, driving by hand, faults to inject and the simulation clock.'),
      s('.amr-missions', 'amr.missions', 'Missions', 'Start a mission, repeat it on a schedule, and press accept at each station as the operator would.'),
      s('.amr-mapping', 'amr.mapping', 'Mapping', 'Build a map by driving the robot around, or load a floor plan image.'),
      s('.amr-runs', 'amr.runs', 'Mission log', 'Each finished mission with its cycle time, safety stops and waiting time; export it as CSV.'),
      s('.amr-guide', 'amr.guide', 'Drive it from a program', 'The provisional HTTP and WebSocket API, with an example.'),
    ],
    plc: [
      s(
        '.pl-status',
        'pl.status',
        'Connection',
        'The address your program connects to and the client that is connected. Online, Silent and Offline test how your program copes.',
      ),
      s(
        '.pl-start-card',
        'pl.start',
        'Start the PLC',
        'The PLC runs as a small program on your computer. The first time, copy the command for your terminal; after that, Start PLC is one click.',
      ),
      s(
        '.pl-cab-panel',
        'pl.cab2',
        'The PLC',
        'A Q-series rack in its cabinet, beside the acquisition program that talks to it. The modules light up as your program reads and writes.',
      ),
      s('.pl-monitor', 'pl.monitor', 'Device monitor', 'Add D, R or W registers, edit values live, and label each one. Your program reads exactly these.'),
      s('.pl-side > :first-child', 'pl.frame', 'Frame decoder', 'Every MC 3E request and response, byte by byte, as it arrives.'),
    ],
  };

  const generic = [
    s('[data-tour="config"]', 'gen.config', 'Configuration', 'Set the device up and apply it; the device comes online.'),
    s('[data-tour="controls"]', 'gen.controls', 'Controls', 'Trigger the actions the real device performs.'),
  ];

  return [intro, ...(device[id] ?? generic), ...outro];
}
