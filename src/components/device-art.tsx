import { useId, type ReactNode, type SVGProps } from 'react';

/**
 * Small illustrations of each simulator, drawn in the same style as its
 * workspace so a card already shows the device you will get. 320 × 200 each;
 * nest them in another SVG with x / y / width / height.
 */
export function DeviceArt({ id, ...svg }: { id: string } & SVGProps<SVGSVGElement>) {
  const uid = useId().replace(/:/g, '');
  const draw = ART[id];
  return (
    <svg viewBox="0 0 320 200" className="device-art" aria-hidden="true" focusable="false" {...svg}>
      <defs>
        <linearGradient id={`${uid}m`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#8b949d" />
          <stop offset=".45" stopColor="#e6e9ec" />
          <stop offset="1" stopColor="#7e8790" />
        </linearGradient>
        <linearGradient id={`${uid}g`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#cfd4d9" />
          <stop offset=".5" stopColor="#e8ebee" />
          <stop offset="1" stopColor="#c9ced3" />
        </linearGradient>
        <linearGradient id={`${uid}d`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3d434b" />
          <stop offset="1" stopColor="#1b1f24" />
        </linearGradient>
        <filter id={`${uid}b`} x="-1" y="-1" width="3" height="3">
          <feGaussianBlur stdDeviation="3.5" />
        </filter>
      </defs>
      {draw ? draw({ metal: `url(#${uid}m)`, grey: `url(#${uid}g)`, dark: `url(#${uid}d)`, blur: `url(#${uid}b)` }) : null}
    </svg>
  );
}

type Paint = { metal: string; grey: string; dark: string; blur: string };

const ART: Record<string, (p: Paint) => ReactNode> = {
  'rfid-handheld': (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      {/* the beam, WiFi-style, aimed down-right */}
      {[0, 1, 2].map((k) => (
        <path
          key={k}
          d={`M${132 + k * 22} ${58 - k * 10} a${46 + k * 30} ${46 + k * 30} 0 0 1 ${10 + k * 18} ${70 + k * 46}`}
          className="art-beam art-pulse"
          style={{ animationDelay: `${k * 0.35}s` }}
        />
      ))}
      {/* tags on the bench */}
      {[
        [204, 104, -8, true],
        [246, 140, 6, true],
        [276, 92, -4, false],
        [214, 158, 10, false],
      ].map(([x, y, r, read], i) => (
        <g key={i} transform={`rotate(${r} ${x} ${y})`}>
          {read && <rect x={Number(x) - 21} y={Number(y) - 11} width="42" height="22" rx="4" fill="#22c55e" opacity=".45" filter={p.blur} />}
          <rect x={Number(x) - 18} y={Number(y) - 9} width="36" height="18" rx="2" fill="#f8fafc" stroke="#9aa3ad" />
          <rect x={Number(x) - 12} y={Number(y) - 5} width="18" height="10" fill="none" stroke="#b08d2c" strokeWidth="1.2" />
          <rect x={Number(x) + 9} y={Number(y) - 2} width="4" height="4" fill="#3a4048" />
        </g>
      ))}
      {/* the MC3300 */}
      <g transform="rotate(-6 80 110)">
        <rect x="40" y="22" width="80" height="34" rx="10" fill="#3a4048" />
        <rect x="52" y="28" width="56" height="12" rx="4" fill="#23282d" />
        <rect x="44" y="44" width="72" height="140" rx="12" fill={p.dark} />
        <rect x="52" y="56" width="56" height="62" rx="2" fill="#f8fafc" />
        <rect x="52" y="56" width="56" height="10" fill="#1565c0" />
        <rect x="56" y="72" width="34" height="4" rx="1" fill="#cbd5e1" />
        <rect x="56" y="80" width="46" height="8" rx="1" fill="#e8f6ee" stroke="#86d1a7" strokeWidth=".6" />
        <rect x="56" y="91" width="46" height="8" rx="1" fill="#e8f6ee" stroke="#86d1a7" strokeWidth=".6" />
        <rect x="56" y="104" width="46" height="9" rx="2" fill="#1565c0" />
        {Array.from({ length: 12 }, (_, k) => (
          <rect key={k} x={55 + (k % 3) * 17} y={126 + Math.floor(k / 3) * 12} width="14" height="8" rx="2" fill="#4a525c" />
        ))}
        <rect x="114" y="84" width="9" height="28" rx="3" fill="#f2c318" />
        <rect x="37" y="84" width="9" height="28" rx="3" fill="#f2c318" />
      </g>
    </>
  ),

  'rfid-reader': (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      <rect x="62" y="40" width="196" height="142" className="art-field art-pulse" />
      {/* the forklift and its stack, driving through */}
      <g className="art-drive">
        <rect x="102" y="76" width="4" height="106" fill="#4b525a" />
        {Array.from({ length: 10 }, (_, k) => (
          <rect key={k} x="60" y={84 + k * 9} width="40" height="7" rx="1" fill="#2563eb" stroke="#1e40af" strokeWidth=".6" />
        ))}
        <rect x="56" y="176" width="50" height="4" fill="#3a4048" />
        <rect x="108" y="128" width="58" height="44" rx="4" fill="#f59e0b" />
        <rect x="118" y="98" width="38" height="32" fill="none" stroke="#3a4048" strokeWidth="3" />
        <rect x="150" y="140" width="22" height="22" rx="3" fill="#d97706" />
        <circle cx="124" cy="176" r="8" fill="#23282d" />
        <circle cx="156" cy="176" r="8" fill="#23282d" />
      </g>
      {/* portal: two posts, a beam, eight antennas */}
      <rect x="48" y="24" width="14" height="158" fill={p.metal} />
      <rect x="258" y="24" width="14" height="158" fill={p.metal} />
      <rect x="44" y="18" width="232" height="16" rx="2" fill="#9aa3ad" />
      {[52, 92, 132].map((y) => (
        <g key={y}>
          <rect x="62" y={y} width="12" height="30" rx="2" fill="#f1f4f6" stroke="#9aa3ad" />
          <rect x="246" y={y} width="12" height="30" rx="2" fill="#f1f4f6" stroke="#9aa3ad" />
        </g>
      ))}
      <rect x="116" y="34" width="34" height="10" rx="2" fill="#f1f4f6" stroke="#9aa3ad" />
      <rect x="170" y="34" width="34" height="10" rx="2" fill="#f1f4f6" stroke="#9aa3ad" />
      <circle cx="268" cy="28" r="3" fill="#22c55e" className="art-blink" />
    </>
  ),

  nutrunner: (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      <rect x="140" y="14" width="168" height="6" rx="3" fill="#9aa3ad" />
      <rect x="208" y="18" width="24" height="12" rx="2" fill="#f2c318" />
      <line x1="220" y1="30" x2="220" y2="48" stroke="#5c656e" strokeWidth="2" strokeDasharray="2 2" />
      <path d="M112 128 C150 128, 170 52, 210 66" fill="none" stroke="#1d2126" strokeWidth="4" strokeLinecap="round" />
      {/* controller, CVI3-style, no logo */}
      <rect x="20" y="28" width="12" height="148" rx="3" fill="#5b636b" />
      <rect x="30" y="26" width="84" height="152" rx="7" fill="#23272c" />
      <rect x="33" y="30" width="2" height="144" fill="#c62828" />
      <rect x="109" y="30" width="2" height="144" fill="#c62828" />
      <rect x="40" y="38" width="64" height="58" rx="2" fill="#f4f6f8" />
      <rect x="40" y="38" width="64" height="9" fill="#1565c0" />
      <rect x="44" y="51" width="56" height="18" rx="1" fill="#bbf7d0" />
      <rect x="44" y="72" width="56" height="18" rx="1" fill="#bbf7d0" />
      <rect x="47" y="56" width="26" height="7" rx="1" fill="#14532d" />
      <rect x="47" y="77" width="18" height="7" rx="1" fill="#14532d" />
      <circle cx="62" cy="108" r="5" fill="#2d3238" stroke="#c62828" />
      <circle cx="82" cy="108" r="5" fill="#2d3238" stroke="#c62828" />
      <rect x="38" y="122" width="68" height="48" rx="3" fill="#9b1c1c" />
      <circle cx="72" cy="146" r="13" fill="none" stroke="#e5a3a3" strokeWidth="1.2" />
      <rect x="26" y="96" width="3" height="30" rx="1" fill="#22c55e" className="art-blink" />
      {/* the tool on its balancer */}
      <rect x="208" y="48" width="24" height="12" rx="3" fill="#3a4048" />
      <rect x="206" y="60" width="28" height="5" fill="#c62828" />
      <rect x="206" y="65" width="28" height="64" rx="7" fill={p.dark} />
      <rect x="203" y="80" width="5" height="18" rx="2" fill="#b91c1c" />
      <rect x="208" y="116" width="24" height="5" rx="2" fill="#22c55e" className="art-pulse" />
      <rect x="215" y="129" width="10" height="24" fill={p.metal} />
      <rect x="212" y="151" width="16" height="10" rx="1" fill="#6b747d" />
      {/* workpiece and bolts */}
      <rect x="146" y="164" width="164" height="16" rx="3" fill={p.grey} stroke="#9aa3ad" />
      {[166, 194, 220, 248, 276].map((x, i) => (
        <circle
          key={x}
          cx={x}
          cy="172"
          r="6"
          fill="#cfd5db"
          stroke={i < 2 ? '#16a34a' : i === 2 ? '#2563eb' : '#7d868f'}
          strokeWidth="2.4"
        />
      ))}
    </>
  ),

  'digital-io': (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      <rect x="10" y="96" width="300" height="10" fill={p.metal} />
      {/* wires */}
      <path d="M266 52 C266 34, 150 30, 150 44" fill="none" stroke="#16a34a" strokeWidth="2.4" />
      <path d="M44 120 C44 174, 120 174, 120 156" fill="none" stroke="#e08a00" strokeWidth="2.4" />
      <path d="M276 140 C276 176, 196 176, 196 156" fill="none" stroke="#8d97a2" strokeWidth="2.4" />
      {/* the box: a Modbus TCP remote I/O coupler on its DIN rail */}
      <rect x="96" y="52" width="128" height="96" rx="6" fill={p.grey} stroke="#a6adb4" />
      <rect x="100" y="42" width="120" height="16" rx="2" fill="#2f6e47" />
      <rect x="100" y="142" width="120" height="16" rx="2" fill="#2f6e47" />
      {Array.from({ length: 7 }, (_, k) => (
        <g key={k}>
          <circle cx={110 + k * 16.6} cy="48" r="3" fill={p.metal} />
          <circle cx={110 + k * 16.6} cy="152" r="3" fill={p.metal} />
          <circle cx={110 + k * 16.6} cy="68" r="2.6" fill={k === 1 || k === 4 ? '#22c55e' : '#9aa3ab'} className={k === 4 ? 'art-blink' : undefined} />
          <circle cx={110 + k * 16.6} cy="132" r="2.6" fill={k === 0 || k === 3 ? '#f59e0b' : '#9aa3ab'} />
        </g>
      ))}
      <rect x="104" y="78" width="112" height="44" rx="3" fill="#2b3036" stroke="#5f6870" />
      <rect x="110" y="85" width="42" height="5" rx="1" fill="#e8ecef" />
      <rect x="110" y="94" width="30" height="4" rx="1" fill="#9aa5b1" />
      <circle cx="166" cy="100" r="7" fill="#d7dce1" stroke="#7d868f" />
      <circle cx="186" cy="100" r="7" fill="#d7dce1" stroke="#7d868f" />
      <line x1="186" y1="100" x2="190" y2="95" stroke="#2b3036" strokeWidth="2" />
      <line x1="166" y1="100" x2="166" y2="94" stroke="#2b3036" strokeWidth="2" />
      <circle cx="205" cy="88" r="2.4" fill="#22c55e" />
      <circle cx="205" cy="100" r="2.4" fill="#22c55e" />
      <circle cx="205" cy="112" r="2.4" fill="#f59e0b" className="art-blink" />
      <path d="M224 100 C 250 100, 270 80, 320 80" fill="none" stroke="#2f6fd0" strokeWidth="4" strokeLinecap="round" />
      {/* a push button, a stack light, a motor */}
      <rect x="250" y="52" width="32" height="34" rx="4" fill="#c9ced4" stroke="#9aa2aa" />
      <circle cx="266" cy="69" r="10" fill="#22a559" stroke="#0f6b37" />
      <rect x="36" y="34" width="16" height="8" rx="4" fill="#3a4048" />
      <rect x="35" y="42" width="18" height="16" fill="#5f2a27" />
      <rect x="35" y="58" width="18" height="16" fill="#5f4b22" />
      <rect x="35" y="74" width="18" height="16" fill="#22c55e" />
      <rect x="31" y="72" width="26" height="20" fill="#22c55e" opacity=".5" filter={p.blur} />
      <rect x="41" y="90" width="6" height="30" fill="#4b525a" />
      <rect x="252" y="118" width="44" height="30" rx="5" fill="#4a6fa5" />
      <g transform="translate(304 133)">
        <g className="art-spin">
          <circle r="8" fill="#d7dce1" stroke="#7d868f" />
          <path d="M0 -7 L2 0 L0 7 L-2 0 Z M-7 0 L0 2 L7 0 L0 -2 Z" fill="#6b747d" />
        </g>
      </g>
    </>
  ),

  'iot-node': (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      <rect x="10" y="104" width="300" height="10" fill={p.metal} />
      {/* the field on I1-I4: push button, proximity sensor, photo-eye, limit switch */}
      {[0, 1, 2, 3].map((k) => (
        <path key={k} d={`M${58 + k * 44} 58 C${58 + k * 44} 74, ${118 + k * 16} 66, ${118 + k * 16} 78`} fill="none" stroke={k === 0 ? '#16a34a' : '#8d97a2'} strokeWidth="2.2" />
      ))}
      <rect x="42" y="22" width="32" height="34" rx="4" fill="#c9ced4" stroke="#9aa2aa" />
      <circle cx="58" cy="39" r="10" fill="#16a34a" stroke="#0f6b37" />
      <circle cx="58" cy="39" r="14" fill="#22c55e" opacity=".35" filter={p.blur} />
      <rect x="94" y="20" width="16" height="32" rx="2" fill="#b9c0c7" stroke="#7d868f" />
      {[26, 32, 38, 44].map((y) => (
        <line key={y} x1="94" y1={y} x2="110" y2={y} stroke="#7d868f" strokeWidth="1" />
      ))}
      <rect x="96" y="52" width="12" height="5" fill="#e8b21f" />
      <rect x="134" y="26" width="24" height="28" rx="3" fill="#2f353b" />
      <circle cx="150" cy="40" r="4" fill="#ef4444" />
      <line x1="158" y1="40" x2="172" y2="40" stroke="#ef4444" strokeWidth="1.4" strokeDasharray="3 2" />
      <rect x="180" y="32" width="24" height="24" rx="3" fill="#e8b21f" stroke="#b5860f" />
      <line x1="192" y1="32" x2="202" y2="18" stroke="#3a4048" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="202" cy="18" r="4" fill="#3a4048" />
      {/* the node: ESP32 + STM32 + W5500 behind its window */}
      <rect x="96" y="80" width="140" height="92" rx="6" fill={p.grey} stroke="#a6adb4" />
      <rect x="100" y="74" width="132" height="14" rx="2" fill="#2f6e47" />
      <rect x="100" y="162" width="132" height="14" rx="2" fill="#2f6e47" />
      <rect x="104" y="100" width="124" height="44" rx="3" fill="#1a2620" stroke="#5f6870" />
      <rect x="108" y="105" width="46" height="34" rx="2" fill="#1d1f22" />
      <rect x="126" y="111" width="22" height="22" rx="1" fill="#c9ced3" />
      <rect x="158" y="108" width="28" height="28" rx="1" fill="#1f3a2a" />
      <rect x="165" y="115" width="14" height="14" fill="#15181b" />
      <rect x="190" y="105" width="34" height="34" rx="2" fill="#1b4f8f" />
      <rect x="208" y="110" width="13" height="22" rx="1" fill="#c4c9ce" />
      <circle cx="200" cy="93" r="3" fill="#22c55e" className="art-blink" />
      <circle cx="214" cy="93" r="3" fill="#9aa3ab" />
      {/* Wi-Fi antenna and the telemetry leaving: JSON up, ACK back */}
      <rect x="222" y="44" width="4" height="30" rx="2" fill="#3a4048" />
      {[8, 14, 20].map((r) => (
        <path key={r} d={`M${224 - r} ${42 - r / 4} a${r} ${r} 0 0 1 ${2 * r} 0`} fill="none" stroke="#2f6fd0" strokeWidth="2" className="art-pulse" />
      ))}
      <path d="M236 128 C 262 128, 278 110, 320 110" fill="none" stroke="#2f6fd0" strokeWidth="4" strokeLinecap="round" />
      <rect x="262" y="76" width="52" height="16" rx="8" fill="#7fe3b6" />
      <text x="288" y="87.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#0b2236" fontFamily="monospace">
        seq ✓
      </text>
      {/* Q1: the stack light, set by the rules */}
      <path d="M118 176 C118 186, 60 186, 60 172" fill="none" stroke="#e08a00" strokeWidth="2.2" />
      <rect x="51" y="120" width="18" height="16" fill="#5f2a27" />
      <rect x="51" y="136" width="18" height="16" fill="#5f4b22" />
      <rect x="51" y="152" width="18" height="16" fill="#22c55e" />
      <rect x="47" y="150" width="26" height="20" fill="#22c55e" opacity=".45" filter={p.blur} />
      <rect x="52" y="112" width="16" height="8" rx="4" fill="#3a4048" />
    </>
  ),

  amr: (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      {/* safety fields on the floor ahead: slow, then stop */}
      <path d="M196 182 L288 182 L280 170 L196 170 Z" fill="#e8901f" opacity=".28" />
      <path d="M196 182 L236 182 L232 170 L196 170 Z" fill="#ef4444" opacity=".45" />
      {/* LiDAR rays */}
      {[150, 162, 176].map((y) => (
        <line key={y} x1="190" y1="148" x2="268" y2={y} stroke="#e6285a" strokeWidth="1" opacity=".6" />
      ))}
      {/* the trolley it pulls */}
      <rect x="8" y="128" width="62" height="6" fill="#8a5cd6" />
      <rect x="8" y="98" width="6" height="36" fill="#8a5cd6" />
      <rect x="18" y="108" width="46" height="20" fill="#b88a55" stroke="#8b6234" />
      {[18, 60].map((x) => (
        <circle key={x} cx={x} cy="176" r="6" fill="#1d2024" />
      ))}
      <rect x="14" y="134" width="4" height="36" fill={p.metal} />
      <rect x="58" y="134" width="4" height="36" fill={p.metal} />
      <rect x="70" y="160" width="20" height="3" fill="#5b636c" />
      {/* the robot: low body, bumper, status strip, LiDAR at the front */}
      <rect x="88" y="140" width="108" height="34" rx="5" fill={p.grey} stroke="#9aa1a8" />
      <rect x="92" y="144" width="100" height="5" rx="2" fill="#2f6fdf" className="art-blink" />
      <rect x="186" y="150" width="10" height="22" rx="3" fill="#f2c400" />
      <rect x="180" y="142" width="14" height="8" rx="2" fill="#23272c" />
      <circle cx="187" cy="146" r="2" fill="#e6285a" />
      <circle cx="112" cy="157" r="7" fill="#c62828" stroke="#f2c400" strokeWidth="2.5" />
      {[104, 176].map((x) => (
        <circle key={x} cx={x} cy="177" r="5.5" fill="#1d2024" />
      ))}
      {/* a person in the way */}
      <circle cx="292" cy="112" r="8" fill="#5b636c" />
      <rect x="284" y="122" width="16" height="34" rx="5" fill="#5b636c" />
      <rect x="285" y="154" width="6" height="28" fill="#5b636c" />
      <rect x="293" y="154" width="6" height="28" fill="#5b636c" />
      <rect x="196" y="20" width="110" height="16" rx="8" fill="#7fe3b6" />
      <text x="251" y="31.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#0b2236" fontFamily="monospace">
        /api/v0 · STOP
      </text>
    </>
  ),

  camera: (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      {/* conveyor */}
      <rect x="0" y="150" width="320" height="10" fill="#3a4048" />
      <rect x="0" y="160" width="320" height="22" fill={p.metal} />
      {[30, 80, 130, 180, 230, 280].map((x) => (
        <circle key={x} cx={x} cy="171" r="6" fill="#8a929b" />
      ))}
      {/* a dolly with one wheel missing */}
      <rect x="150" y="104" width="44" height="32" fill="#b88a55" stroke="#8b6234" />
      <rect x="198" y="112" width="40" height="24" fill="#b88a55" stroke="#8b6234" />
      <rect x="140" y="134" width="108" height="9" fill="#e57a1f" />
      <path d="M140 136 L132 92 L142 92" fill="none" stroke="#3d4650" strokeWidth="3.5" />
      {[152, 180, 236].map((x) => (
        <circle key={x} cx={x} cy="147" r="6.5" fill="#1d2024" />
      ))}
      <rect x="206" y="143" width="3" height="5" fill="#7b838b" />
      {/* the webcam on its arm, and what it sees */}
      <rect x="38" y="10" width="6" height="172" fill="#5b636c" />
      <rect x="40" y="18" width="70" height="5" fill="#5b636c" />
      <path d="M104 40 L132 160 L264 160 L118 40 Z" fill="#2f6fd0" opacity=".1" />
      <rect x="94" y="22" width="34" height="22" rx="6" fill="#23272c" />
      <circle cx="111" cy="33" r="7" fill="#0e1114" stroke="#5f6870" />
      <circle cx="111" cy="33" r="3" fill="#2f6fd0" className="art-blink" />
      {/* the program's box around the gap */}
      <rect x="194" y="134" width="26" height="20" fill="none" stroke="#ff4d4f" strokeWidth="2.5" />
      <rect x="194" y="122" width="44" height="12" fill="#ff4d4f" />
      <text x="216" y="131" textAnchor="middle" fontSize="8" fontWeight="700" fill="#fff" fontFamily="monospace">
        NG 0.91
      </text>
      <rect x="238" y="20" width="72" height="16" rx="8" fill="#7fe3b6" />
      <text x="274" y="31.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#0b2236" fontFamily="monospace">
        /stream
      </text>
      {/* stack light: red for the NG */}
      <rect x="288" y="58" width="16" height="8" rx="4" fill="#3a4048" />
      <rect x="287" y="66" width="18" height="16" fill="#ef4444" />
      <rect x="283" y="64" width="26" height="20" fill="#ef4444" opacity=".5" filter={p.blur} />
      <rect x="287" y="82" width="18" height="16" fill="#5f4b22" />
      <rect x="287" y="98" width="18" height="16" fill="#1f4a32" />
      <rect x="293" y="114" width="6" height="36" fill="#4b525a" />
    </>
  ),

  plc: (p) => (
    <>
      <rect x="0" y="182" width="320" height="18" className="art-floor" />
      <rect x="10" y="26" width="300" height="146" rx="4" className="art-plate" />
      <rect x="18" y="40" width="284" height="122" rx="2" fill="#aeb5bc" />
      {/* power, CPU, Ethernet, then I/O modules */}
      {[
        [22, 44, 'pwr'],
        [68, 32, 'cpu'],
        [102, 30, 'eth'],
        [134, 30, 'io'],
        [166, 30, 'io'],
        [198, 30, 'io'],
        [230, 30, 'io'],
        [262, 36, 'io'],
      ].map(([x, w, kind], i) => {
        const xx = Number(x);
        const ww = Number(w);
        return (
          <g key={i}>
            <rect x={xx} y="44" width={ww - 2} height="114" rx="2" fill={p.grey} stroke="#9aa1a8" />
            <rect x={xx + 3} y="50" width={ww - 8} height="22" rx="1" fill="#1b1e22" />
            {kind === 'pwr' && <circle cx={xx + 10} cy="61" r="2.6" fill="#22c55e" />}
            {kind === 'cpu' && (
              <>
                <circle cx={xx + 9} cy="57" r="2.2" fill="#22c55e" className="art-blink" />
                <circle cx={xx + 9} cy="65" r="2.2" fill="#4b5563" />
                <circle cx={xx + 20} cy="57" r="2.2" fill="#22c55e" />
              </>
            )}
            {kind === 'eth' && (
              <>
                <circle cx={xx + 9} cy="57" r="2.2" fill="#22c55e" />
                <circle cx={xx + 19} cy="57" r="2.2" fill="#f59e0b" className="art-blink" />
                <rect x={xx + 7} y="128" width="14" height="12" rx="1" fill="#2a2e33" />
              </>
            )}
            {kind === 'io' &&
              Array.from({ length: 8 }, (_, k) => (
                <rect
                  key={k}
                  x={xx + 6 + (k % 4) * 5.4}
                  y={54 + Math.floor(k / 4) * 8}
                  width="3.4"
                  height="3.4"
                  fill={(k + i) % 3 === 0 ? '#f87171' : '#4b5563'}
                  className={(k + i) % 5 === 0 ? 'art-blink' : undefined}
                  style={{ animationDelay: `${(k * 0.17).toFixed(2)}s` }}
                />
              ))}
            {kind === 'pwr' && <rect x={xx + 6} y="118" width={ww - 14} height="30" rx="2" fill="#9aa1a8" />}
            {kind === 'cpu' && <rect x={xx + 6} y="84" width={ww - 14} height="14" rx="1" fill="#c3c9cf" />}
            {kind === 'io' && <rect x={xx + 3} y="82" width={ww - 8} height="70" rx="2" fill="#5b636b" />}
            <rect x={xx + 3} y="74" width={ww - 8} height="4" fill="#e2692a" />
          </g>
        );
      })}
      <path d="M116 140 C116 190, 220 176, 320 186" fill="none" stroke="#2f6fd0" strokeWidth="4" strokeLinecap="round" />
    </>
  ),
};
