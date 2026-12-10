import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { NUM_INPUTS, NUM_INPUTS_TOTAL, NUM_OUTPUTS } from '../../simulators/iot-node/firmware';
import { fieldDeviceLabel, type FieldDevice, type IotNodeSimulator } from '../../simulators/iot-node/iot-node';
import { useT } from '../../lib/i18n';
import { Defs, inputArt, outputArt, type InKind } from '../dio/dio-scene';

/** Drawn at this size and scaled to fit, never cut. */
const W = 880;
const H = 520;
const TOP = 176; // top of the input terminal block
const BOT = 352; // bottom of the output terminal block
const IN_Y = 30;
const OUT_Y = 408;

const ART: Record<Exclude<FieldDevice, 'none'>, InKind> = {
  button: 'start',
  switch: 'door',
  prox: 'prox',
  eye: 'eye',
  limit: 'limit',
  sel: 'sel',
  estop: 'estop',
};

/** Q1..Q4 drive these, left to right. */
const OUTPUTS: { name: string; kind: 'tower' | 'buzzer' | 'relay' | 'lamp' }[] = [
  { name: 'Stack light', kind: 'tower' },
  { name: 'Buzzer', kind: 'buzzer' },
  { name: 'Relay', kind: 'relay' },
  { name: 'Pilot lamp', kind: 'lamp' },
];

/** A push button acts while held (mouse, touch or keyboard); every other device toggles. */
function inputProps(sim: IotNodeSimulator, i: number) {
  const device = sim.state.wiring[i];
  const on = sim.state.raw[i];
  const momentary = device === 'button';
  const press = () => sim.setInput(i, momentary ? true : !sim.state.raw[i]);
  const release = () => momentary && sim.setInput(i, false);
  return {
    role: 'button',
    tabIndex: 0,
    'aria-pressed': on,
    'aria-label': `I${i + 1} ${fieldDeviceLabel(device)}`,
    className: `iot-dev${on ? ' on' : ''}`,
    onPointerDown: (e: React.PointerEvent) => {
      e.preventDefault();
      press();
      if (!momentary) return;
      const up = () => {
        release();
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
      };
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (!e.repeat) press();
    },
    onKeyUp: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') release();
    },
  };
}

/**
 * The IoT Node on its DIN rail: the box with the ESP32, the STM32F411 and the
 * W5500 behind its window, I1–I11 on top (I12–I19 on the expansion module),
 * Q1–Q4 and the four analog inputs below, the DHT22, the network, and the
 * field wired to it. Outputs are drawn, never clicked: only the rules move them.
 */
export function IotScene({ sim, children }: { sim: IotNodeSimulator; children?: ReactNode }) {
  const t = useT();
  const st = sim.state;
  const cfg = st.loaded.config;
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      const strip = (el.nextElementSibling as HTMLElement | null)?.offsetHeight ?? 56;
      const room = window.innerHeight - Math.min(top, window.innerHeight * 0.45) - 16 - strip;
      setScale(Math.min(1.3, el.clientWidth / W, Math.max(0.45, room / H)));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, []);

  const expansion = cfg.addonType.toLowerCase() === 'ekspansi_input';
  const expMissing = expansion && st.faults.expansion;
  const gsm = cfg.addonType.toLowerCase() === 'gsm';
  const pitch = 24;
  const modW = (NUM_INPUTS + 1) * pitch + 36;
  const expW = 9 * 22 + 30;
  const modX = expansion ? 150 : 440 - modW / 2;
  const expX = modX + modW + 28;
  const T = (i: number) => (i < NUM_INPUTS ? modX + 18 + pitch * (i + 0.5) : expX + 15 + 22 * (i - NUM_INPUTS + 0.5));
  const Qx = (i: number) => modX + 18 + pitch * (i + 0.5);
  const Ax = (i: number) => modX + 18 + pitch * (i + 6.5);

  const visible = expansion ? NUM_INPUTS_TOTAL : NUM_INPUTS;
  const inPitch = W / visible;
  const inX = (i: number) => inPitch * (i + 0.5);
  const kIn = Math.min(1, inPitch / 100);
  const outX = (i: number) => 150 + i * 195;

  const run = sim.runLed();
  const err = sim.errBlinks();
  const active = sim.activeIf();
  const analog = sim.analogNow();
  const dhtBad = st.faults.dht;
  const bit = (mask: number, i: number) => (mask >> i) & 1;
  const wireOn = (i: number) => st.raw[i] && st.wiring[i] !== 'none';

  const wire = (key: string, x1: number, y1: number, x2: number, y2: number, on: boolean, cls: string) => {
    const my = (y1 + y2) / 2;
    const d = `M${x1} ${y1} C${x1} ${my},${x2} ${my},${x2} ${y2}`;
    return (
      <g key={key} className={`iot-wire ${cls}${on ? ' on' : ''}`}>
        {on && <path d={d} className="glow" />}
        <path d={d} />
      </g>
    );
  };
  const terminals = (x0: number, y: number, n: number, pitchX: number, bottom: boolean, color = '#2f6e47') => (
    <g>
      <rect x={x0} y={y} width={n * pitchX + 12} height={24} rx={2} fill={color} stroke="#214f33" />
      {Array.from({ length: n }, (_, i) => {
        const x = x0 + 6 + pitchX * (i + 0.5);
        return (
          <g key={i}>
            <circle cx={x} cy={y + (bottom ? 17 : 7)} r={4} fill="url(#dio-metal)" stroke="#5b646d" strokeWidth={0.6} />
            <rect x={x - 4} y={y + (bottom ? 3 : 14)} width={8} height={7} rx={1} fill="#14191d" />
          </g>
        );
      })}
    </g>
  );
  const led = (key: string, x: number, y: number, on: boolean, c: string) => (
    <g key={key}>
      {on && <circle cx={x} cy={y} r={6.5} fill={c} opacity={0.5} filter="url(#dio-glow)" />}
      <circle cx={x} cy={y} r={3.4} fill={on ? c : '#9aa3ab'} stroke="#6c757e" strokeWidth={0.6} />
    </g>
  );
  const label = (x: number, y: number, ch: string, name: string | null, on: boolean) => (
    <g className="iot-label">
      <text x={x} y={y} className={`ch${on ? ' on' : ''}`}>
        {ch}
      </text>
      {name && (
        <text x={x} y={y + 12} className="name">
          {name}
        </text>
      )}
    </g>
  );

  const wx = modX + 12;
  const ww = modW - 24;
  const esp = wx + 6;
  const stm = wx + 100;
  const eth = wx + ww - 70;

  return (
    <section className="panel iot-scene-panel">
      <div className="iot-stage-box" ref={box} style={{ height: H * scale }}>
        <svg className="iot-stage" width={W * scale} height={H * scale} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`IoT Node box ${cfg.boxID}`}>
          <Defs />
          <rect width={W} height={H} className="iot-wall" />
          <rect x={modX - 104} y={160} width={(expansion ? expX + expW : modX + modW) - modX + 190} height={212} rx={4} className="iot-plate" />

          {/* wires first, under everything */}
          {Array.from({ length: visible }, (_, i) =>
            st.wiring[i] === 'none' ? null : wire(`wi${i}`, inX(i), IN_Y + 92 * kIn, T(i), TOP, wireOn(i) && !(i >= NUM_INPUTS && expMissing), 'di'),
          )}
          {OUTPUTS.map((o, i) => wire(`wo${i}`, Qx(i), BOT, outX(i), OUT_Y + (o.kind === 'tower' ? -8 : 0), bit(st.qMask, i) === 1, 'do'))}

          {/* the DIN rail */}
          <rect x={modX - 100} y={256} width={(expansion ? expX + expW : modX + modW) - modX + 180} height={14} fill="url(#dio-rail)" stroke="#9aa3ac" />

          {/* DHT22 */}
          <g>
            <rect x={modX - 84} y={206} width={44} height={60} rx={3} fill="#f4f6f8" stroke="#9aa2aa" />
            {Array.from({ length: 12 }, (_, k) => (
              <rect key={k} x={modX - 78 + (k % 4) * 9} y={212 + Math.floor(k / 4) * 10} width={6} height={6} rx={1} fill="#c9ced3" />
            ))}
            <text x={modX - 62} y={282} className="iot-mono small" textAnchor="middle">
              DHT22
            </text>
            <text x={modX - 62} y={294} className={`iot-mono small${dhtBad ? ' bad' : ''}`} textAnchor="middle">
              {dhtBad ? t('iot.scene.dht.err', 'no reply') : `${st.temp.toFixed(1)}°C ${st.hum.toFixed(1)}%`}
            </text>
            <path d={`M${modX - 40} 236 C${modX - 24} 236,${modX - 16} 250,${modX} 250`} className="iot-cable" />
          </g>

          {/* the main box */}
          <rect x={modX} y={188} width={modW} height={152} rx={6} fill="url(#dio-body)" stroke="#a6adb4" />
          {terminals(modX + 6, TOP, NUM_INPUTS + 1, pitch, false)}
          {terminals(modX + 6, BOT - 24, NUM_OUTPUTS + 1, pitch, true)}
          {terminals(modX + 6 + pitch * 6, BOT - 24, 5, pitch, true, '#3b4f6e')}
          {Array.from({ length: NUM_INPUTS }, (_, i) => (
            <g key={`di${i}`}>
              {led(`ld${i}`, T(i), 210, bit(st.published, i) === 1, '#22c55e')}
              <text x={T(i)} y={222} className="iot-mono num" textAnchor="middle">
                {i + 1}
              </text>
            </g>
          ))}
          <text x={Qx(NUM_INPUTS)} y={TOP - 4} className="iot-mono tiny" textAnchor="middle">
            COM
          </text>
          <text x={modX + 14} y={236} className="iot-mono id">
            IoT NODE · BOX {cfg.boxID}
          </text>
          <g>
            <circle cx={modX + modW - 76} cy={232} r={3.6} className={`iot-led run ${run}`} />
            {st.txBlink > 0 && <circle key={st.txBlink} cx={modX + modW - 76} cy={232} r={3.6} className="iot-led tx" />}
            <text x={modX + modW - 70} y={235} className="iot-mono tiny">
              RUN
            </text>
            <circle cx={modX + modW - 38} cy={232} r={3.6} className={`iot-led err e${err}`} />
            <text x={modX + modW - 32} y={235} className="iot-mono tiny">
              ERR
            </text>
          </g>

          {/* the window: ESP32, STM32F411, W5500 */}
          <rect x={wx} y={242} width={ww} height={58} rx={3} fill="#1a2620" stroke="#5f6870" />
          <g>
            <rect x={esp} y={248} width={84} height={46} rx={2} fill="#1d1f22" />
            {Array.from({ length: 12 }, (_, k) => (
              <g key={k}>
                <circle cx={esp + 6 + k * 6.6} cy={251} r={1.1} fill="#c9a227" />
                <circle cx={esp + 6 + k * 6.6} cy={291} r={1.1} fill="#c9a227" />
              </g>
            ))}
            <rect x={esp + 38} y={255} width={30} height={30} rx={1} fill="#c9ced3" stroke="#8d969f" strokeWidth={0.6} />
            <text x={esp + 53} y={273} className="iot-mono chip" textAnchor="middle">
              ESP32
            </text>
            <path d={`M${esp + 71} 258 h8 v4 h-6 v4 h6 v4 h-6 v4 h6 v4 h-8`} stroke="#c9a227" strokeWidth={1} fill="none" />
          </g>
          <g>
            <rect x={stm} y={252} width={58} height={38} rx={2} fill="#1f3a2a" />
            <rect x={stm + 14} y={258} width={30} height={26} fill="#15181b" />
            <text x={stm + 29} y={274} className="iot-mono chip light" textAnchor="middle">
              STM32
            </text>
            <circle cx={stm + 8} cy={258} r={1.6} fill={st.faults.stm ? '#ef4444' : '#22c55e'} />
          </g>
          <g>
            <rect x={eth} y={248} width={64} height={46} rx={2} fill="#1b4f8f" />
            <rect x={eth + 8} y={261} width={20} height={20} fill="#15181b" />
            <text x={eth + 18} y={273} className="iot-mono chip light" textAnchor="middle">
              W5500
            </text>
            <rect x={eth + 40} y={254} width={24} height={34} rx={1} fill="#c4c9ce" stroke="#7d868f" strokeWidth={0.6} />
            <rect x={eth + 44} y={263} width={16} height={14} fill="#23282d" />
            <circle cx={eth + 46} cy={257} r={1.6} fill={st.links.lan ? '#22c55e' : '#58625b'} />
            <circle cx={eth + 58} cy={257} r={1.6} fill={active === 'eth' ? '#f59e0b' : '#6b5a3a'} className={active === 'eth' ? 'iot-blink' : undefined} />
          </g>
          <rect x={wx} y={242} width={ww} height={58} rx={3} fill="url(#dio-glass)" />

          {/* outputs and analog inputs */}
          {Array.from({ length: NUM_OUTPUTS }, (_, i) => (
            <g key={`q${i}`}>
              {led(`lq${i}`, Qx(i), 312, bit(st.qMask, i) === 1, '#f59e0b')}
              <text x={Qx(i)} y={BOT + 11} className="iot-mono num" textAnchor="middle">
                Q{i + 1}
              </text>
            </g>
          ))}
          {analog.map((a, i) => (
            <g key={`a${i}`}>
              <text x={Ax(i)} y={316} className="iot-mono tiny" textAnchor="middle">
                {st.faults.ads ? '—' : a.volts.toFixed(2)}
              </text>
              <text x={Ax(i)} y={BOT + 11} className="iot-mono num" textAnchor="middle">
                A{i + 1}
              </text>
            </g>
          ))}
          <path d={`M${Ax(4)} ${BOT} C${Ax(4)} ${BOT + 30},${Ax(4) + 40} ${BOT + 34},${Ax(4) + 60} ${BOT + 34}`} className="iot-cable thin" />

          {/* expansion module */}
          {expansion && (
            <g className={expMissing ? 'iot-missing' : undefined}>
              <rect x={expX} y={188} width={expW} height={152} rx={6} fill="url(#dio-body)" stroke="#a6adb4" />
              {terminals(expX + 6, TOP, 9, 22, false)}
              {Array.from({ length: 8 }, (_, k) => (
                <g key={k}>
                  {led(`le${k}`, T(NUM_INPUTS + k), 210, !expMissing && bit(st.published, NUM_INPUTS + k) === 1, '#22c55e')}
                  <text x={T(NUM_INPUTS + k)} y={222} className="iot-mono num" textAnchor="middle">
                    {NUM_INPUTS + k + 1}
                  </text>
                </g>
              ))}
              <text x={expX + 14} y={250} className="iot-mono id">
                EXP · 8 DI
              </text>
              {expMissing && (
                <text x={expX + expW / 2} y={290} className="iot-mono bad" textAnchor="middle">
                  {t('iot.scene.exp.missing', 'NOT DETECTED')}
                </text>
              )}
              <path d={`M${modX + modW} 300 C${modX + modW + 14} 300,${expX - 14} 300,${expX} 300`} className="iot-cable thin" />
            </g>
          )}

          {/* network: the LAN cable, the Wi-Fi antenna, the GSM add-on */}
          {(() => {
            const right = expansion ? expX + expW : modX + modW;
            return (
              <g>
                <rect x={right} y={262} width={16} height={22} rx={2} fill="#6b747d" stroke="#4c545c" />
                {st.links.lan && <path d={`M${right + 16} 273 C ${right + 70} 273, ${W - 90} 214, ${W} 214`} className={`iot-lan${active === 'eth' ? ' active' : ''}`} />}
                <g transform={`translate(${modX + modW - 20} ${TOP - 4})`} className={st.links.wifi ? 'iot-wifi on' : 'iot-wifi'}>
                  <rect x={-2} y={-34} width={4} height={34} rx={2} fill="#3a4048" />
                  {[8, 14, 20].map((r, k) => (
                    <path key={r} d={`M${-r} ${-34 - k * 2} a${r} ${r} 0 0 1 ${2 * r} 0`} className={`arc${active === 'wifi' ? ' active' : ''}`} />
                  ))}
                </g>
                {gsm && (
                  <g transform={`translate(${modX - 150} 300)`}>
                    <rect x={0} y={0} width={46} height={30} rx={3} fill="#2b3036" />
                    <text x={23} y={19} className="iot-mono chip light" textAnchor="middle">
                      GSM
                    </text>
                    <rect x={36} y={-24} width={4} height={24} rx={2} fill="#3a4048" />
                    <circle cx={38} cy={-26} r={3} fill={st.links.gsm && !st.faults.gsm ? '#22c55e' : '#9aa3ab'} />
                  </g>
                )}
                <text x={W - 8} y={202} className="iot-mono lan" textAnchor="end">
                  {active ? `${active.toUpperCase()} → ${cfg.transport.type} ${cfg.transport.host || '?'}:${cfg.transport.port}` : t('iot.scene.offline', 'no network')}
                </text>
              </g>
            );
          })()}

          {/* the field: inputs */}
          {Array.from({ length: visible }, (_, i) => {
            const device = st.wiring[i];
            if (device === 'none') {
              return (
                <g key={`in${i}`} className="iot-empty">
                  {label(inX(i), 14, `I${i + 1}`, null, false)}
                </g>
              );
            }
            return (
              <g key={`in${i}`} {...inputProps(sim, i)}>
                <title>{`I${i + 1} · ${fieldDeviceLabel(device)}`}</title>
                <g transform={`translate(${inX(i)} ${IN_Y}) scale(${kIn})`}>
                  <rect x={-50} y={-4} width={100} height={98} className="hit" />
                  {inputArt(ART[device], st.raw[i])}
                </g>
                {label(inX(i), 14, `I${i + 1}`, inPitch >= 70 ? fieldDeviceLabel(device) : null, bit(st.published, i) === 1)}
              </g>
            );
          })}

          {/* the field: outputs, driven by the rules only */}
          {OUTPUTS.map((o, i) => {
            const on = bit(st.qMask, i) === 1;
            return (
              <g key={o.name} className="iot-out">
                <title>{`Q${i + 1} · ${o.name} — ${t('iot.scene.rules', 'set by the rules in config.json')}`}</title>
                <g transform={`translate(${outX(i)} ${OUT_Y})`}>
                  {o.kind === 'tower' ? <Tower on={on} /> : outputArt(o.kind, on)}
                </g>
                {label(outX(i), 506, `Q${i + 1}`, o.name, on)}
              </g>
            );
          })}
        </svg>
      </div>
      {children}
    </section>
  );
}

/** A stack light whose green segment is Q1. */
function Tower({ on }: { on: boolean }) {
  return (
    <>
      <rect x={-13} y={-8} width={26} height={8} rx={4} fill="#3a4047" />
      <rect x={-13} y={0} width={26} height={22} fill="#5f2a27" stroke="#1f2428" strokeWidth={0.8} />
      <rect x={-13} y={24} width={26} height={22} fill="#5f4b22" stroke="#1f2428" strokeWidth={0.8} />
      {on && <rect x={-18} y={46} width={36} height={26} fill="#22c55e" opacity={0.55} filter="url(#dio-glow)" />}
      <rect x={-13} y={48} width={26} height={22} fill={on ? '#22c55e' : '#28502f'} stroke="#1f2428" strokeWidth={0.8} />
      <rect x={-4} y={72} width={8} height={10} fill="#4b525a" />
      <rect x={-16} y={80} width={32} height={6} rx={2} fill="#3a4047" />
    </>
  );
}
