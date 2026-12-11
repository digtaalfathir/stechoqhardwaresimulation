# Stechoq Hardware Simulation

Virtual hardware laboratory for testing industrial device integrations without physical hardware.

Each simulator reproduces three things about a real device: its **state**, its **actions** and its
**communication**. The UI is only how you drive and observe the simulation — the engine has no UI
dependencies at all.

## Commands

| Command                | What it does                                 |
| ---------------------- | -------------------------------------------- |
| `npm run dev`        | Dev server with HMR                          |
| `npm run remote-io-bridge` | Remote I/O bridge: HTTP 8205, Modbus TCP 1502, MQTT 1884 (`dio-bridge` is an alias) |
| `npm run iot-node-bridge` | IoT Node bridge: sends the node's messages over TCP / HTTP / MQTT / WebSocket, HTTP 8202 |
| `npm run camera-bridge` | Camera bridge: MJPEG stream for OpenCV and the results receiver, HTTP 8203 |
| `npm run amr-bridge` | AMR bridge: runs the robot and its PROVISIONAL API, HTTP + WebSocket 8204 |
| `npm run build`      | Typecheck, then build to `dist/`           |
| `npm run check`      | Headless self-check of the simulation engine |
| `npm run preview`    | Serve the production build locally           |

Requires Node 20+ (developed on Node 20).

## Deploying to Cloudflare Pages

| Setting       | Value             |
| ------------- | ----------------- |
| Build command | `npm run build` |
| Build output  | `dist`          |
| Node version  | `20`            |

Routing is hash-based (`/#/simulators/rfid-handheld`), so no SPA rewrite rules or `_redirects` file
are needed and deep links survive a hard refresh. There is no backend: the app is static files.

## Live simulators

| Device                      | Id                | Transport                                         |
| --------------------------- | ----------------- | ------------------------------------------------- |
| RFID Handheld Scanner       | `rfid-handheld` | REST — really sent                               |
| RFID Reader (fixed gate)    | `rfid-reader`   | REST — really sent                               |
| Nutrunner / Tightening Tool | `nutrunner`     | Open Protocol — telegrams generated              |
| IoT Node                    | `iot-node`      | TCP, HTTP POST, MQTT, WebSocket — sent via local bridge |
| Camera (Webcam)             | `camera`        | MJPEG stream and HTTP POST — via local bridge |
| AMR600                      | `amr`           | PROVISIONAL HTTP + WebSocket API — via local bridge |
| PLC (MC Protocol)           | `plc`           | MC Protocol 3E — really served, via local bridge |

Everything that speaks REST — both RFID readers —
**really sends** its payload to the configured endpoint and reports the response: status, message and
timing. A failure on screen is a real one (rejected, unreachable, or CORS). Sending lives in the base
`Simulator`, so any device reports its traffic the same way and the send-result panel works for all
of them.

Every workspace opens with a **guided tour** the first time it is visited in a browser: the page
dims, each part is highlighted in turn with a card explaining what it does, Esc skips it, and the
**Tour** button in the workspace header replays it. The steps live in
[src/components/tour-steps.ts](src/components/tour-steps.ts); a step whose element is not on screen
is left out.

The handheld is a **Zebra MC33-style device running a copy of the WMS RFID Suite app** (the APK's own
screens, colours and wording, taken from its user manual). Tags lie on a bench beside it; the antenna's
range follows the app's Power setting (0–300). **Holding the trigger** — the grip trigger, the yellow
key, a side key or the space bar — reads every tag in range over and over, nearer tags more often and
stronger; **releasing it** posts the unique tags once, as one batch, exactly as the APK does. Then the
app's own behaviour: Kuat / Sedang / Lemah quality, BARU / LAMA, Scan Baru vs Lanjutkan, ✓ Terkirim or
a one-line failure with Kirim Ulang (code 500 becomes the fixed "hubungi Tim WMS" line), the "Tag belum
terkirim" question before unsent tags are dropped, the success / failure tones, Riwayat Log with its
last 30 attempts and resend, and replacement mode stopping at the first tag. Each tag is posted as
`{ "idHex": "<EPC>", "rssi": "strong" | "medium" | "low" }` — the app's quality label, not dBm. In
**WO mode** a successful send shows the server's judgement under the summary, as the APK does:
`WO <number> (<type>) actual/planning · 10 Data Match, 5 RFID Not Registered, …`, read from
`data.wo` and `data.tags[].note`, grouped by note in first-seen order and coloured green / red / blue /
orange (Data Match / Not Registered / Duplicate / anything else); a failed send leaves it, Scan Baru
clears it, and an answer without `data.tags` (register mode) shows nothing. Settings live on the
device's own Pengaturan screen. Barcode mode, the floating bubble, the update banner and CSV backup are
not simulated. The device is in [src/components/handheld/](src/components/handheld/); the behaviour
in [src/simulators/rfid/rfid-handheld.ts](src/simulators/rfid/rfid-handheld.ts).

The gate is an **8-antenna portal at the warehouse door** (three per side, two overhead), drawn in
isometric, that a **forklift drives a stack of RR through** — one pass per load, up to 18 RR, all
stacked on the forks. The gate reports as one reader on one antenna. While the load is in the field it
posts **every interval only what the antennas caught in that window**: tags arrive spread over 2–4
reports and repeat while still in the field, and the whole load is reported before the forklift drives
off. The report timeline shows each POST as new vs. repeated tags — the deduplication your consumer
has to do. The load is an EPC list, editable or randomised; editing it mid-pass loads the next
forklift. The scene is in [src/components/gate/](src/components/gate/), the behaviour in
[src/simulators/rfid/rfid-reader.ts](src/simulators/rfid/rfid-reader.ts).

The handheld fills its **RR Type** and **Factory** dropdowns from the host itself — read once when the
workspace opens and again whenever the base URL changes, since each host holds different master data.
A scan sends the factory's `code`; a replacement sends its `id`, which is a different number only the
host knows (DENSO is code 5022 but id 200), so a factory outside the loaded list blocks the
replacement instead of guessing. If a host does not serve those lists, the dropdowns fall back to
built-in values and say so, without taking the workspace away.

The nutrunner speaks **Open Protocol**: a MID 0001/0002 handshake and a MID 0060 subscribe when the
configuration is applied, then a byte-accurate MID 0061 revision 1 telegram per fastening, a MID 0062
acknowledge, and MID 0071 for tool alarms. The telegrams are **generated for inspection**, because a
browser cannot open a TCP socket to port 4545 — everything above the socket is faithful, so a
consumer's parser can be checked against them byte for byte. Telegram building and annotation live in
[src/simulators/nutrunner/open-protocol.ts](src/simulators/nutrunner/open-protocol.ts); `npm run check`
asserts the declared length, every field offset and the torque x100 encoding.

The workspace is a **tightening station**: a tower controller in the style of a CVI3 (no logo) whose
screen shows torque and angle against their limits, the tool hanging from its balancer over a plain
workpiece with one bolt per fastening in the batch. **Holding the trigger** (the button or the space
bar) runs the fastening; letting go early stops it short and reports NG with torque LOW, as a real tool
does. Beside it the torque × angle curve is drawn live inside its acceptance window, with the previous
curve faint behind it; under it, the last results and the latest MID 0061 split field by field. The
station is in [src/components/nutrunner/](src/components/nutrunner/).

The **Remote I/O (Modbus)** is a generic remote I/O for practising Modbus — a Modbus TCP coupler on
a DIN rail with 4, 8 or 16 digital inputs and outputs, the kind of module any SCADA or PLC polls. It
is **not the IoT Node**: the IoT Node is a client that pushes telemetry to a server and waits for an
acknowledgement, while this module is a server that waits to be read. It is **not listed on the
site** for now (removed from `registry.ts`, so `#/simulators/digital-io` no longer opens); the engine, its
check and the bridge stay in the repository, and adding the line back in the registry restores it.

The field is wired to it: start and stop buttons, a proximity sensor, a photo-eye, a limit switch, a
door switch, a selector and an E-stop on the inputs; a stack light, a solenoid valve, a buzzer, a
pilot lamp, a motor and a relay on the outputs. Clicking a device switches its channel (push buttons
only while held); 4, 8 or 16 channels redraw the module and the field. Beside it the **process
image** shows both Modbus bit tables with their words, and the last frame byte for byte — the FC02
reply, the FC05 write or the FC15 write — split into MBAP header and PDU. Under it, one table per
direction with addresses, a comment per channel (kept in this browser), change counts and times.

The network side is [public/remote-io-bridge.mjs](public/remote-io-bridge.mjs): one file, Node
built-ins only (its MQTT broker is a small MQTT 3.1.1 implementation, not a package), served by the
site itself like the PLC bridge. Start it next to the app:

```sh
npm run remote-io-bridge                 # from this repository
node remote-io-bridge.mjs                # the file downloaded from /remote-io-bridge.mjs
node remote-io-bridge.mjs --http-port 8305 --modbus-port 1503 --mqtt-port 1885
```

Every listener binds to `127.0.0.1` only. The ports stay clear of the IoT Node practice server (MQTT
1883) and the IoT Node bridge (8202); each can also be set with `RIO_HTTP_PORT`, `RIO_MODBUS_PORT` and
`RIO_MQTT_PORT`. The workspace finds the bridge at `http://127.0.0.1:8205`, shares one I/O image
across all three protocols, and its connection guide shows the ports the bridge actually reports:

| Protocol   | Local connection                     | Usage |
| ---------- | ------------------------------------ | ----- |
| Modbus TCP | `127.0.0.1:1502`, Unit ID `1`        | FC02 reads DIs; FC01 reads DO coils; FC05 / FC15 write DO coils. Wire addresses are zero-based (`DI01` / `DO01` = offset `0`); the UI's 10001 / 00001 labels are human-readable references. Other function codes answer exception 01. |
| MQTT       | `127.0.0.1:1884`                     | Subscribe to `stechoq/rio/RIO-01/#`: `/state` (retained) and `/events`; publish `{ "channel": "DI01", "value": 1 }` to `/inputs/set`, or a DO command to `/outputs/set`. QoS 0 delivery, retained messages, last will; no authentication. |
| REST       | `http://127.0.0.1:8205/api/io/state` | `GET` the current state; `POST` `{ "channel": "DI01", "value": 1 }` to `/api/io/inputs`, or the equivalent `DO01` command to `/api/io/outputs`. |

The broker has no authentication, which is why nothing binds beyond loopback; do not forward these
ports to a network. The workspace polls the bridge and shows the real Modbus requests and MQTT
commands from local clients. The module is drawn in [src/components/dio/](src/components/dio/).

The **IoT Node** is the node from the training kit — an ESP32 + STM32F411 + W5500 box — modelled on
its firmware rather than on a document. It is a **client**: it measures, gives each message a `seq`,
queues it like the SD-card log and pushes it to a server until that server sends an ACK. The field
starts mixed — a push button on I1, then proximity sensors, photo-eyes, limit switches, a door switch,
a selector and an e-stop up to I11 (I12–I19 with the input expansion), each changeable under Wiring.
An input counts only after 500 ms of stable level, so a short tap is ignored and a press and a release are two messages. Q1–Q4 cannot be clicked: only the rules in
`config.json` move them (`"Q1:OR:I1,I2"`; the last rule for an output wins, `NOT` uses its first
input). A1–A4 are driven by a constant, a wave, noise, a step or a drift and sent as the firmware's
0–255 value; the DHT22 temperature is truncated to tenths in float32, as the STM32 does. The payload
is byte for byte the firmware's:

```json
{"timestamp":"2026-12-10T08:15:30Z","env":{"temp":27.5,"hum":61.0},"dig_in":[1,0,0,0,0,0,0,0,0,0,0],"an_in":[128,0,0,0],"q":[1,0,0,0],"seq":29949089}
```

Delivery follows the firmware too: the ESP32 waits 3 s for `{"ack_seq":N,"status":"ok"}`, the STM32
waits 20 s, three attempts make a round, then a back-off of 1, 2, 4 … 60 s. The first `seq` after a
boot comes from the RTC (minutes since 1970) unless `seq.dat` or the queue holds a higher one. A
periodic message goes every 15 minutes. Pull the LAN cable and RUN stays lit while ERR blinks three
times after 30 s; plug it back and the queue drains in order. A silent server, a failing DHT22, ADS,
SD card, RTC, expansion or GSM module, and a lost STM32 link each behave as the firmware handles
them. **Speed up time ×60** shortens the firmware timers for practice and shows a red badge while it
is on — the hardware has no such switch.

`config.json` replaces the BLE app: import one from a node, edit it in the form or as raw JSON, and
export it to load back over BLE. Fields the firmware would correct are corrected here as well, with
the reason on screen — an unknown `mode` or `priority` becomes `ethernet`, an unknown `type` becomes
`tcp`, `ws` needs Wi-Fi, GSM needs `addon.type` `gsm` and cannot do `ws`. `transport.ssl` is read
but never used by the firmware, so the connection stays plain. The sample file uses fictitious
values only.

A page cannot open TCP or MQTT connections, so [public/iot-node-bridge.mjs](public/iot-node-bridge.mjs)
does the sending, as the ESP32 would — one file, Node 20+ built-ins only (its MQTT and WebSocket
clients are small implementations, not packages), listening on `127.0.0.1:8202` and accepting
requests only from localhost and this site:

```sh
npm run iot-node-bridge                  # from this repository
node iot-node-bridge.mjs                 # the file downloaded from /iot-node-bridge.mjs
node iot-node-bridge.mjs --http-port 8302 --allow-origin https://example.test
```

| `transport.type` | What the node does                                                                 |
| ---------------- | ---------------------------------------------------------------------------------- |
| `tcp`            | Connects, sends `<length>\n<json>`, reads one ACK line. `path` is unused.          |
| `httppost`       | A raw HTTP/1.1 `POST` to `path` with `Connection: close`; the body is the ACK.      |
| `mqtt`           | Client id `iot-node-<boxID>`, publishes to `path`, waits on `iot/ack/<boxID>`.     |
| `ws`             | Wi-Fi only. One text message to `path`; the ACK comes back as text.                |

To practise against the **Server-IoT-Node** practice server (a separate repository: TCP 5001, HTTP
and WebSocket 5002 at `/wsiot`, MQTT 1883, dashboard at `http://127.0.0.1:5002/`), run it from its
own folder and press *Use these settings* in the workspace guide. Its MQTT ACK topic defaults to
`iot/<deviceId>/ack` while the firmware listens on `iot/ack/<boxID>`, so for MQTT start it with:

```sh
MQTT_ACK_TOPIC_PREFIX='iot/ack/{deviceId}' node index.js
```

and set `transport.path` to `iot/<boxID>/data`. The node is drawn in
[src/components/iot-node/](src/components/iot-node/); the firmware model is in
[src/simulators/iot-node/firmware.ts](src/simulators/iot-node/firmware.ts) and is checked by
`npm run check` against the exact payload, the rules, the ACK parser and every `config.json` fix.

The **Camera (Webcam)** stands in for the USB webcam of the AI Vision class. The participant's
YOLO program reads a camera through OpenCV; on the practice bench the source is `0`, here it is the
MJPEG stream of [public/camera-bridge.mjs](public/camera-bridge.mjs). The program does not change —
only the source in its config file does.

The workspace plays a scenario video, draws each frame on a canvas at the stream's size (1280×720 or
640×480, up to 30 fps) with the chosen conditions — brightness, blur, noise, a shifted view — and
posts it to the bridge as a JPEG. That canvas is exactly what the program receives. The bridge
serves the frames as `multipart/x-mixed-replace` at the stream's own rate, repeating the last frame
when the page sends fewer, as a stalled camera would. With no video yet, a built-in **demo clip**
(drawn on the canvas, 24 s) sends six dollies down a conveyor; two are missing a wheel. Your own
video can be opened instead, with its **sidecar** — the answer key:

```json
{ "segments": [ { "from": 0.0, "to": 2.5, "label": "OK", "classes": ["roda"] } ] }
```

`from` is inclusive and `to` exclusive, in seconds of video time; `label` is `OK` or `NG`. Bad or
overlapping segments are dropped with the reason on screen. The scenario videos themselves (parts
OK/NG, dollies with and without all wheels, PPE/hazard) are still to be added by the team.

The program POSTs each verdict to `/result`:

```json
{ "camera": "CAM-01", "frame_id": 1532, "timestamp": "2026-12-10T08:15:30Z", "result": "NG",
  "detections": [ { "class": "roda", "confidence": 0.91, "box": [412, 288, 96, 94] } ] }
```

`box` is x, y, width, height in pixels; `frame_id` is the program's own counter. A malformed result
is refused with `400` and a list of reasons. The dashboard counts Inspected, OK and NG, **missed
defects** (key NG, result OK) and **false alarms** (key OK, result NG), fills the 2×2 table, lights
the stack light green or red with a buzzer, and draws the last result's boxes over the picture.
Results export as CSV or JSON per result (video time, key, result, top confidence) and the 2×2 table
as its own CSV. *Take photo* saves the frame being streamed to
`./dataset/<latih|validasi>/<label>/<label>_0001.jpg` beside the bridge.

**Limitation — how a result is keyed.** The bridge stamps each result with the video time of the
last frame it served when the result *arrived*, not of the frame the program analysed (the format
carries no reference to it). A slow model, or OpenCV's own buffering, is scored slightly later in the
video, so near a segment change a verdict can be keyed by the next segment.

```sh
npm run camera-bridge                     # from this repository
node camera-bridge.mjs                    # the file downloaded from /camera-bridge.mjs
node camera-bridge.mjs --results-only     # practice bench: a real webcam, no stream
node camera-bridge.mjs --http-port 8303 --dataset ./images --allow-origin https://example.test
```

It listens on `127.0.0.1:8203` only and answers pages from this site or localhost; programs and
`curl` send no `Origin` and are always served. With `--results-only` (V-12) there is no stream and
no frames: the program on the mini PC reads the webcam itself and POSTs to the same `/result`, and
the same dashboard counts its verdicts without a key.

A small example program — OpenCV reads the source from `config.json` and POSTs a guessed result;
no YOLO — is also shown in the workspace guide:

```json
{
  "source": "http://127.0.0.1:8203/stream",
  "camera": "CAM-01",
  "result_url": "http://127.0.0.1:8203/result",
  "every_n_frames": 15
}
```

```python
"""Read the camera, decide, POST the result.

The same program runs on the practice bench and in the simulator; only
config.json differs: "source": 0 is the USB webcam, the bridge URL is the
simulator. This example decides at random instead of running YOLO.
"""
import json
import random
import urllib.error
import urllib.request
from datetime import datetime, timezone

import cv2

cfg = json.load(open("config.json"))
cap = cv2.VideoCapture(cfg["source"])
if not cap.isOpened():
    raise SystemExit(f"cannot open {cfg['source']}")

frame_id = 0
while True:
    ok, frame = cap.read()  # read every frame, so the picture stays current
    if not ok:
        break
    frame_id += 1
    if frame_id % cfg.get("every_n_frames", 15):
        continue
    h, w = frame.shape[:2]
    # Your model goes here: detections = model(frame) ...
    result = random.choice(["OK", "NG"])
    detections = [{"class": "roda", "confidence": round(random.uniform(0.5, 0.99), 2),
                   "box": [w // 3, h // 2, w // 10, h // 8]}]
    body = {"camera": cfg["camera"], "frame_id": frame_id,
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "result": result, "detections": detections}
    req = urllib.request.Request(cfg["result_url"], json.dumps(body).encode(),
                                 {"Content-Type": "application/json"})
    try:
        print(frame_id, result, urllib.request.urlopen(req, timeout=2).read().decode())
    except urllib.error.HTTPError as e:
        print(frame_id, "refused:", e.read().decode())
```

The frame pump lives in [src/components/camera/](src/components/camera/) and keeps streaming while
you browse other pages; a hidden browser tab still slows its timers, and on a machine without GPU
help a noisy 720p frame takes long to encode — the status bar shows the new frames reaching the
bridge each second. The sidecar, scoring and exports are in
[src/simulators/camera/vision.ts](src/simulators/camera/vision.ts) and checked by `npm run check`;
the bridge checks its stream, the result format and the dataset paths with `--check`.

The **AMR600** is an autonomous mobile robot on a 2D factory floor. **Its interface is PROVISIONAL:**
the AMR600 interface specification does not exist yet, so the robot speaks a stand-in API, `/api/v0`
(HTTP + JSON and a WebSocket), invented only to make the simulator drivable. It is labelled as such in
the code, in the workspace and here. When the real interface is known — the AMR600's own, or rosbridge —
[src/simulators/amr/adapter.ts](src/simulators/amr/adapter.ts) is the one browser file to replace;
programs written against `/api/v0` will need changing too.

The robot runs in [public/amr-bridge.mjs](public/amr-bridge.mjs) (HTTP 8204, Node built-ins only), so
a program can drive it over the network while the workspace draws it. The bridge simulates:

- **Map** — the built-in *Dojo* floor (20 × 12 m, 0.05 m cells: walls, racks, lanes, stations, a
  charger and a trolley bay), or a floor-plan image imported in the workspace (dark = wall, at a given
  m/px), or a map built by the robot's own scans.
- **Differential drive** with acceleration limits; a **270° LiDAR** at 10 Hz with a little noise.
- **Mapping by teleop** — log-odds occupancy from the scans; saved, navigation plans only through what
  the scans saw free.
- **Localization** — the pose the robot reports wanders a few centimetres from the truth; a fault
  loses it, and *Set pose* (initial pose) near the truth recovers it.
- **A\*** on an inflated grid (8-connected, no corner cutting, line-of-sight shortcuts) and a
  **pure-pursuit** follower that stops before it finishes.
- **Safety fields** from the LiDAR: a *slow* field and a *stop* field ahead, both growing with speed
  (and with the trolley's longer braking). A person or pallet in the path slows the robot, then stops it;
  it resumes when the path clears, and gives up after 30 s. In the last metre to a trolley station it
  switches to a small near-field set at creeping speed, as AMRs switch fields when docking.
- **E-stop** (the button on the robot, and `POST /api/v0/estop`) and **reset**; bumper contact stops it.
- **Battery** drain per metre and per hour, **docking** (approach, then straight in) and charging.
- **Trolley** hook / unhook: a trailer that follows the hitch, slower, wider turns, longer braking.
- **Missions** — steps of station + action (`accept`, `pass`, `hook`, `unhook`, `dock`), queued with a
  repeat count and interval; an `accept` waits for the station's button (or an optional *auto-accept*,
  marked as a practice aid). Each run is logged; the log exports as CSV — the *20-mission test* button
  fills it quickly.
- **Faults** — Wi-Fi lost (the API answers 503 and the robot holds), localization lost, docking fails.
- **Time ×1 / ×2 / ×5 / ×10**, shown in red on the workspace whenever it is not ×1.

Robot parameters sit in one `ROBOT` object at the top of the bridge, marked
**"PROVISIONAL — replace with AMR600 data"**: footprint 1.075 × 0.73 m, 1.0 m/s, 0.5 / 1.0 m/s²,
LiDAR 15 m, stop field 0.2 m + braking distance, slow field a further 0.6 m + 0.8 s × speed, 0.05 %/m battery,
trolley 1.2 × 0.8 m. None of these are measured from the robot yet.

| Endpoint (PROVISIONAL)                          | What it does                                        |
| ----------------------------------------------- | --------------------------------------------------- |
| `GET /api/v0/status`                            | state, estimated pose, velocity, battery, safety, mission |
| `GET /api/v0/scan` · `GET /api/v0/map`          | LiDAR ranges · occupancy grid (base64) and stations |
| `POST /api/v0/goal`                             | `{"x","y","theta"}` or `{"station":"S1"}`           |
| `POST /api/v0/cancel` · `/teleop`               | stop the goal · `{"v","w"}`, resent within 0.5 s    |
| `POST /api/v0/estop` · `/reset`                 | software e-stop and its reset                       |
| `POST /api/v0/localization/initialpose`         | relocalize                                          |
| `POST /api/v0/dock` · `/undock` · `/trolley/hook` · `/trolley/unhook` | charger and trolley           |
| `POST /api/v0/mapping/start` · `/mapping/stop`  | `{"save": true}`                                    |
| `GET/POST /api/v0/missions` · `POST /missions/start` · `/accept` · `/cancel` | define, queue (`repeat`, `interval_s`, `auto_accept_s`), accept |
| `GET /api/v0/missions/runs` · `/missions/log.csv` | the mission log                                   |
| `WS /api/v0/ws`                                 | status + scan at 10 Hz; `{"op":"POST /api/v0/teleop","body":{…}}` |

The CSV has one row per finished run: `run, mission, name, of, started_at, ended_at, cycle_time_s,
result, reason, safety_stops, blocked_wait_s, distance_m, steps_done, steps`. `/sim/*` routes are the
workspace's simulator controls (obstacles, faults, maps, speed) and are not part of any robot interface.

```
npm run amr-bridge                 # from this repository
node amr-bridge.mjs                # the file downloaded from /amr-bridge.mjs
node amr-bridge.mjs --http-port 8304 --allow-origin https://example.test
node amr-bridge.mjs --check        # self-check, also part of npm run check
```

What differs from a real AMR: the floor is flat and perfect, obstacles are flat shapes the LiDAR
sees fully, the localization error is modelled rather than produced by scan matching, and Wi-Fi loss
holds the robot at once. `--check` asserts A* (found and no path), the stop on an obstacle in the
stop field and the resume, battery drain, the longer stopping distance with a trolley, missions with
accept, docking, mapping and the API.

The PLC is the one device a browser cannot be on its own: an acquisition program *connects to* a
PLC, and a page can neither accept a TCP connection nor start a program on the visitor's machine. So
the socket half is [public/mc-plc.mjs](public/mc-plc.mjs) — one file, no dependencies, **served by
the site itself** at `/mc-plc.mjs` — and the workspace shows the command that downloads and runs it,
with a tab per terminal (picked from the visitor's OS):

| Terminal                   | Command                                                                   |
| -------------------------- | ------------------------------------------------------------------------- |
| Linux / macOS, Windows CMD | `curl -fsSL https://<site>/mc-plc.mjs -o mc-plc.mjs && node mc-plc.mjs` |
| Windows PowerShell         | `irm https://<site>/mc-plc.mjs -OutFile mc-plc.mjs; node mc-plc.mjs`    |

The download is the shell's job, not Node's — `fetch` only exists from Node 18, while the bridge runs
on Node 14+. CMD can share the Linux line because `curl` ships with Windows 10+; PowerShell aliases
`curl` to `Invoke-WebRequest`, hence `irm`. A download button covers everything else. No server, no
repo, no install. The workspace polls `http://localhost:8201` and connects by itself the moment the
bridge is up. Chrome may ask once to allow the site to reach the local network.

**One-click Start / Stop.** A page cannot start a program, but it can open a link the OS hands to a
registered one. Running the same command with `--install` once (Windows, Linux) copies the bridge
to a fixed folder and registers `stechoq-plc://`: on Windows in `HKCU\Software\Classes` through a
hidden `wscript` launcher, on Linux as a `.desktop` file plus one line in `~/.config/mimeapps.list`
(what `xdg-mime` would write; not every desktop ships xdg-utils). From then on **Start PLC** in the
workspace launches it in the background with no window, and **Stop PLC** shuts it down over HTTP. The
link passes nothing into the process — any page could fire it. A launched bridge leaves on its own
after 10 minutes with no workspace calling, a second Start exits because the port is taken, and its
output goes to `mc-plc.log` beside the installed copy. Re-run the install command to update;
`node mc-plc.mjs --uninstall` removes it all. macOS is not covered: use the command without `--install`.

The workspace draws the PLC as a **Q-series rack in its cabinet**: a red power supply, a CPU with a
built-in Ethernet port, I/O modules wired into the ducts, blank covers, and a LAN cable to the
acquisition program. The model names follow the real modules; no maker's logo is drawn. The LEDs follow
the real state: POWER and MODE when the bridge runs, RUN when it answers, ERR blinking when it is
silent, SD/RD on every frame, and the cable comes out when the PLC goes offline (the I/O LEDs are
decoration). Below it are a **device monitor** in the GX Works manner (device, a comment kept in the
browser, value in DEC or HEX, client reads and writes, rows lighting up as the client touches them) and
a **frame decoder** that colours the bytes of any MC frame by field. The cabinet is scaled to the window
so it is never cut. Code: [src/components/plc/](src/components/plc/).

The bridge answers **MC Protocol 3E binary** batch word reads (`0401`) and writes (`1401`) for D, R
and W, with Q and iQ-R sub-commands, exactly as the CPU would. Each browser tab gets its own PLC on
its own port — the first is `localhost:8200` — and keeps it across reloads (`localStorage`). If the
bridge restarts, the workspace asks for the same port again and puts its registers back. Registers
appear as soon as the client reads them. *Zero & Restore* holds every register at 0 for a while — a
jig change — and the Online / Silent / Offline modes make the PLC answer, accept but never answer
(client timeouts), or refuse connections.

Inside this repo, `npm run mc-plc` runs the same file. It can also be hosted once for everyone
(`MC_PORTS`, `HTTP_PORT`, `PUBLIC_HOST`, `SESSION_IDLE_MIN`; build the site with
`VITE_PLC_BRIDGE_URL` pointing at it, behind HTTPS) — not needed for the local setup above.

Devices still in the catalog but not implemented (REST API Device, TCP Device) appear as planned
rows in the explorer. The Camera (Webcam) replaced the planned Industrial Camera: YOLO needs pictures.

## Layout

```
src/
├── simulators/
│   ├── core/            Simulator base class, shared types, wire builders
│   ├── rfid/            RFID handheld + gate reader, master data
│   ├── nutrunner/       Tightening tool
│   ├── digital-io/      Remote I/O (Modbus) — socket side: public/remote-io-bridge.mjs
│   ├── iot-node/        IoT Node firmware model — socket side: public/iot-node-bridge.mjs
│   ├── camera/          Camera (Webcam): sidecar, scoring, exports — socket side: public/camera-bridge.mjs
│   ├── amr/             AMR600: world polling and the PROVISIONAL API adapter — robot: public/amr-bridge.mjs
│   ├── plc/             MC Protocol PLC (socket side: public/mc-plc.mjs)
│   ├── registry.ts      The one place devices are registered
│   └── engine.check.ts  npm run check
├── components/          Workspace, event stream, inspector, send result, device art, settings menu
│   ├── handheld/        The MC33 device, its tag bench and the WMS RFID Suite app
│   ├── gate/            The isometric 8-antenna gate and the forklift going through
│   ├── nutrunner/       The tightening station, the torque curve and the MID 0061 decoder
│   ├── dio/             The Remote I/O module, its field devices and the Modbus process image
│   ├── iot-node/        The node, its field, delivery, config.json and the practice-server guide
│   ├── camera/          The frame pump and demo clip, the dashboard and the guide
│   ├── amr/             The floor map, robot panel, missions, mapping, logs and the guide
│   └── plc/             The Q-series rack, the device monitor and the frame decoder
├── pages/               Home, explorer, workspace, docs, about
├── lib/                 Hash router, React binding, settings store, i18n
└── styles.css
```

## Theme and language

The header settings menu carries two controls, both persisted in `localStorage`
(`shs.settings`) and applied to `<html>` as `data-theme` / `lang`:

- **Theme** — light or dark. Defaults to the OS preference. Every colour is a CSS
  custom property in [src/styles.css](src/styles.css); the dark theme restates the
  tokens only, so components never branch on theme.
- **Language** — English or Indonesian. English lives inline at the call site
  (`t('nav.home', 'Home')`) and only the Indonesian dictionary is maintained, in
  [src/lib/i18n.ts](src/lib/i18n.ts). A missing key falls back to English rather than
  rendering a raw key.

Device-domain vocabulary stays English on purpose — field labels (`Reader ID`,
`Target Torque`), event names and protocol names are what the real hardware, its
manual and its protocol spec use.

## Adding a simulator

Subclass `Simulator`, declare metadata, a config schema, actions, state and behaviour, then add one
line to `src/simulators/registry.ts`. The workspace renders configuration, controls, live state,
event stream, payload inspector and communication log from those declarations — no UI work needed.

```ts
export class ConveyorSimulator extends Simulator<ConveyorState> {
  readonly meta = { id: 'conveyor', name: 'Conveyor', category: 'Factory Devices', ... };
  readonly configFields = [{ key: 'speed', label: 'Belt Speed', type: 'number', default: 0.4 }];
  readonly actions = [{ id: 'start', label: 'Start Belt', tone: 'primary' }];

  protected initialState() { return { running: false, metres: 0 }; }
  protected onAction(id: string) { /* behaviour, then this.emit(...) */ }
  stateRows() { return [{ label: 'Belt', value: this.state.running ? 'RUNNING' : 'STOPPED' }]; }
  samplePayload() { return { device_id: 'CNV-01', running: true }; }
}
```

A device that needs a purpose-built view (as the handheld, gate, nutrunner, Remote I/O and PLC
do) gets a folder under `src/components/` and a branch in `workspace.tsx`. Everything else stays
generic.

Devices that need a new protocol view add a builder returning a `TransportFrame` in
`src/simulators/core/wire.ts`; the inspector prints whatever it is handed.

## Dependencies

React, Vite, TypeScript, esbuild. No router, no state library, no UI kit, no icon package — hash
routing, `useSyncExternalStore`, hand-written CSS and inline SVG cover it. The bridges in `public/`
use Node built-ins only, so each runs as one downloaded file.
