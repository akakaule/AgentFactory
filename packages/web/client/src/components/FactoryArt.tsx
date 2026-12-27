import { memo, type CSSProperties } from 'react';

// Each bay spans five 280-unit stations. Repeat the sky and belt for larger fleets.
const crew = [
  { name: 'Pip', paint: '#68dbff', base: '#20bfea', shade: '#1477b2' },
  { name: 'Bolt', paint: '#ffbc57', base: '#ff922f', shade: '#c35329' },
  { name: 'Pixel', paint: '#bd9aff', base: '#9966f9', shade: '#6036bf' },
  { name: 'Echo', paint: '#ff91bc', base: '#fd658f', shade: '#c53665' },
  { name: 'Nova', paint: '#67edbb', base: '#20d5a2', shade: '#128378' },
] as const;
type Member = typeof crew[number]['name'];
export const BAY_SIZE = crew.length;
export type StationState = 'working' | 'quiet' | 'idle';

/** What stands at a station: which of the crew it looks like, and its name while it has a task. */
export interface Robot { look: number; name: string | null; state: StationState }

/** The robot for a task. It follows from the task number alone, so other agents, the station and a
 *  reload never change it; the number in the name keeps two robots of the same look apart. */
export function robotFor(key: string): { look: number; name: string } {
  const number = /\d+$/.exec(key)?.[0] ?? '';
  const look = Number(number.slice(-6)) % BAY_SIZE; // the last digits are enough, and never too large
  return { look, name: `${crew[look]!.name} ${number || key}` };
}

export function lookStyle(look: number): CSSProperties {
  const member = crew[look]!;
  return {
    '--paint': member.paint, '--base': member.base, '--shade': member.shade,
    '--delay': `-${look * 1.16}s`,
  } as CSSProperties;
}

// Each station has its own silhouette and tool. Local origin is the top of the helmet.
const accessories = {
  Pip: <g><path d="M-23 21-32-3" strokeWidth="8"/><path d="M-23 21-32-3" stroke="#92e5fd" strokeWidth="3"/>
    <circle cx="-32" cy="-4" r="9" fill="#22c0fa"/><circle cx="-34" cy="-7" r="3" fill="white" stroke="none"/>
    <path d="M-15 18Q-2 6 16 17l-3 10H-9z" fill="#a2e8ff" strokeWidth="3"/></g>,
  Bolt: <g><path d="M-61 40Q-63-1 0-1Q56-1 60 40" fill="#ffb528"/>
    <path d="M-49 32Q-46 12-19 8M23 9q20 6 22 20" fill="none" stroke="#ffdf61" strokeWidth="6"/>
    <path d="M-7 32-9 2Q-8-4 0-4h11Q20-4 19 4l-3 26" fill="#ffca30" strokeWidth="4"/>
    <path d="M-66 37Q-26 27 60 34L73 41Q77 50 61 49Q0 41-60 51Q-71 50-66 37Z" fill="#ffc333"/>
    <path d="M-56 41q56-8 111-3" fill="none" stroke="#fff094" strokeWidth="3"/></g>,
  Pixel: <g><path d="M-67 62Q-71 2-17 2H17Q70 2 66 64" fill="none" strokeWidth="13"/>
    <path d="M-67 62Q-71 2-17 2H17Q70 2 66 64" fill="none" stroke="#9761f8" strokeWidth="6"/>
    <rect x="-76" y="46" width="21" height="45" rx="9" fill="#6142b7"/><rect x="55" y="46" width="21" height="45" rx="9" fill="#6142b7"/>
    <path d="M-68 57v21M68 57v21" stroke="#f398fb" strokeWidth="5"/>
    <rect x="-23" y="-3" width="46" height="12" rx="6" fill="#bf92ff" strokeWidth="4"/></g>,
  Echo: <g><path d="M-58 43Q-69-9-56-6L-23 18M26 17 53-6Q65-9 57 42" fill="#ff739e"/>
    <path d="M-51 26-54 6-37 18M38 17 51 6 50 26" fill="#ae345f" stroke="none"/>
    <path d="M-4 21l5 8 6-8" strokeWidth="4" fill="none" stroke="#ffd3e2"/></g>,
  Nova: <g><path d="M-13 13C-42-9-4-15 0 11Q10-13 34-7Q31 12 7 15" fill="#70f5a1" strokeWidth="4"/>
    <path d="M-4 2l5 13L16 3" fill="none" stroke="#188969" strokeWidth="3"/>
    <path d="M-15 15Q0 5 15 15L11 24H-11z" fill="#8ff8d8" strokeWidth="3"/></g>
};

function Helmet({ name, sleeping = false }: { name: Member; sleeping?: boolean }) {
  const shift = { Pip: 5, Bolt: 6, Pixel: 0, Echo: -6, Nova: -5 }[name];
  const smile = name === 'Nova' || name === 'Pip';
  return <g stroke="#090c1d" strokeWidth="5" fill="var(--base)">
    <rect x="-69" y="52" width="138" height="35" rx="11" fill="var(--shade)"/>
    <rect x="-61" y="13" width="122" height="95" rx="42" fill="var(--shade)"/>
    <rect x="-58.5" y="15.5" width="117" height="79" rx="38" stroke="none"/>
    <path d="M-48 38Q-38 19-17 20H15Q35 20 44 31" fill="none" stroke="var(--paint)" strokeWidth="7"/>
    <path d="M-42 32q6-7 17-8m9-1h5" stroke="white" opacity=".8" fill="none" strokeWidth="4"/>
    <g transform={`translate(${shift} 0)`}>
      <rect x="-48" y="39" width="96" height="56" rx="25" fill="var(--shade)" stroke="none"/>
      <rect x="-46" y="37" width="92" height="54" rx="24" fill="url(#factory-face)"/>
      <path d="M-36 54Q-32 44-19 44H4" fill="none" stroke="#7685a7" strokeWidth="3"/>
      <path d="M25 86q11-1 14-10" fill="none" stroke="#414763" strokeWidth="2.5"/>
      <g stroke="none">
        {sleeping ? <path d="M-28 62q8 8 16 0M12 62q8 8 16 0" fill="none" stroke="var(--paint)" strokeWidth="4"/> : (
          <g className="eyes" fill="var(--paint)">
            {smile ? <path d="M-26 66q6-13 13 0M13 66q6-13 13 0" fill="none" stroke="var(--paint)" strokeWidth="6"/> :
              <><rect x="-25" y="53" width="12" height="21" rx="6"/><rect x="13" y="53" width="12" height="21" rx="6"/><path d="M-20 58v4m38-4v4" stroke="#fff" strokeWidth="3.5"/></>}
          </g>
        )}
        <path d="M-6 71q6 7 12 0" stroke="var(--paint)" strokeWidth="3.5" fill="none"/>
        <path d="M-32 74h7m50 0h7" stroke="#f18daf" strokeWidth="4.5" opacity=".68"/>
      </g>
    </g>
    {accessories[name]}
  </g>;
}

const glove = <><path d="M-12 0q1-12 13-12Q13-12 13 0q0 12-13 12Q-13 12-12 0Z" fill="var(--base)" stroke="#090c1d" strokeWidth="4"/>
  <path d="M-6-4q2-4 7-3" stroke="#fff" opacity=".67" fill="none" strokeWidth="3"/></>;
const tools = {
  Pip: <g><g transform="translate(38 114) rotate(12)">
      <rect x="-22" y="-31" width="44" height="56" rx="5" fill="#3977ab"/>
      <rect x="-16" y="-25" width="32" height="43" rx="2" fill="#d4f5ff" stroke="none"/>
      <rect x="-9" y="-34" width="18" height="11" rx="3" fill="#83a6c4" strokeWidth="3"/>
      <path d="M-10-14H9M-10-6H6M-10 2H9" stroke="#5692c1" strokeWidth="3"/>
      <g transform="translate(22 7)">{glove}</g>
    </g>
    <g className="tap">
      <path d="M-40 106l5-9 43 14 8 9-12 1z" fill="#ffcb55" strokeWidth="3"/>
      <path d="M-40 106l5-9 7 2-4 10z" fill="#ff8088" strokeWidth="3"/>
      <g transform="translate(-18 117)">{glove}</g>
    </g></g>,
  Bolt: <g><g transform="translate(-45 120)">{glove}</g>
    <g className="wrench">
      <path d="M29 123 61 86Q56 67 77 63l-6 13 8 7 12-6Q90 96 71 96l-30 38Z" fill="#a5b6d6"/>
      <path d="M47 111l15-18M64 78l3-6" fill="none" stroke="#e0e9fa" strokeWidth="3"/>
      <g transform="translate(40 119)">{glove}</g>
    </g></g>,
  Pixel: <g><g className="tap"><g transform="translate(-43 116)">{glove}</g></g>
    <g className="tap" style={{ animationDelay: '-.26s' }}><g transform="translate(43 116)">{glove}</g></g>
    <path d="M-40 141-47 102q0-5 5-5h84q5 0 5 5l-7 39z" fill="#56618b"/>
    <path d="M-41 103h82" stroke="#919dc1" strokeWidth="3"/>
    <path d="m-9 116-6 5 6 5m18-10 6 5-6 5M3 113l-6 16" stroke="#e6c6ff" strokeWidth="3" fill="none"/>
    <rect x="-49" y="139" width="98" height="8" rx="4" fill="#909bc0" strokeWidth="3.5"/></g>,
  Echo: <g><g transform="translate(45 120)">{glove}</g>
    <g className="scan">
      <path d="M-46 93l15 33" strokeWidth="16"/><path d="M-46 93l15 33" stroke="#b27c68" strokeWidth="8"/>
      <circle cx="-55" cy="79" r="26" fill="#ffc860"/>
      <circle cx="-55" cy="79" r="19.5" fill="#77c4ed" strokeWidth="3"/>
      <path d="M-71 76q0-10 14-13m-9 23 19-19m-8 22 12-11" fill="none" stroke="#d3f6ff" strokeWidth="4"/>
      <g transform="translate(-36 117)">{glove}</g>
    </g></g>,
  Nova: <g><g className="lift">
      <use href="#factory-parcel" transform="translate(0 143) scale(.8)"/>
      <circle cx="-2" cy="122" r="13" fill="#65edb5" strokeWidth="3"/>
      <path d="M-8 122l5 5 8-10" fill="none" strokeWidth="3.5"/>
      <g transform="translate(-33 126)">{glove}</g>
      <g transform="translate(33 126)">{glove}</g>
    </g></g>
};

export function Avatar({ look }: { look: number }) {
  return (
    <svg className="af-line-avatar" style={lookStyle(look)} aria-hidden="true" viewBox="-76 -22 152 152">
      <Helmet name={crew[look]!.name}/>
    </svg>
  );
}

function Worker({ index, robot: { look, name, state } }: { index: number; robot: Robot }) {
  const member = crew[look]!;
  const plate = Math.max(92, (name?.length ?? 0) * 11 + 20);
  return (
    <g className={`worker ${state}`} transform={`translate(${140 + index * 280} 155)`} style={lookStyle(look)}>
      {name && <g className="name">
        <rect x={-plate / 2} y="-64" width={plate} height="33" rx="11" fill="#0c1024" fillOpacity=".95" stroke="var(--paint)" strokeWidth="1.8"/>
        <path d="M-6-25H6L0-18Z" fill="var(--paint)"/>
        <text x="0" y="-41" textAnchor="middle" fill="var(--paint)" fontSize="19" fontWeight="700">{name}</text>
      </g>}
      <ellipse cx="0" cy="157" rx="80" ry="12" fill="#0c1026" opacity=".65"/>
      <g stroke="#090c1d" strokeWidth="5">
        <path d="M-35 127h29v28h-36v-10q0-6 7-7zM35 127H6v28h36v-10q0-6-7-7z" fill="var(--shade)"/>
        <path d="M-39 146h25m28 0h25" stroke="var(--base)" strokeWidth="5"/>
        <rect x="-38" y="84" width="76" height="56" rx="20" fill="var(--shade)"/>
        <rect x="-32" y="92" width="64" height="37" rx="15" fill="var(--base)" stroke="none"/>
        <path d="M-31 101q-15 0-13 16m75-16q15 0 13 16" strokeWidth="25" fill="none"/>
        <path d="M-31 101q-15 0-13 16m75-16q15 0 13 16" strokeWidth="16" stroke="var(--shade)" fill="none"/>
        <rect x="-15" y="108" width="30" height="21" rx="6" fill="#26314e" strokeWidth="3"/>
        <path d="M-8 115H7m-15 7H0" stroke="var(--paint)" strokeWidth="3"/>
        <g className="breathe"><Helmet name={member.name} sleeping={state === 'idle'}/></g>
        {state === 'idle' ? (
          <>
            <g transform="translate(-45 120)">{glove}</g>
            <g transform="translate(45 120)">{glove}</g>
            <path d="M67 6h9l-9 10h9m5-35h14L81-4h14" fill="none" stroke="#deedff" strokeWidth="3.5"/>
          </>
        ) : tools[member.name]}
      </g>
    </g>
  );
}

const definitions = (
  <defs>
    <linearGradient id="factory-face" x2=".3" y2="1">
      <stop stopColor="#384564"/><stop offset=".45" stopColor="#141931"/><stop offset="1" stopColor="#070b20"/>
    </linearGradient>
    <linearGradient id="factory-space" x2="0" y2="1">
      <stop stopColor="#0b102b"/><stop offset=".52" stopColor="#222556"/><stop offset="1" stopColor="#745596"/>
    </linearGradient>
    <radialGradient id="factory-nebula">
      <stop stopColor="#9054c7" stopOpacity=".5"/><stop offset="1" stopColor="#47378f" stopOpacity="0"/>
    </radialGradient>
    <linearGradient id="factory-planet" x1="0" x2=".8" y2="1">
      <stop stopColor="#f8a7fb"/><stop offset=".24" stopColor="#a375ef"/><stop offset=".67" stopColor="#5944be"/><stop offset="1" stopColor="#312a77"/>
    </linearGradient>
    <linearGradient id="factory-moon" x2=".9" y2=".6">
      <stop stopColor="#82ceff"/><stop offset=".44" stopColor="#4572c7"/><stop offset="1" stopColor="#2e346e"/>
    </linearGradient>
    <linearGradient id="factory-steel" x2="0" y2="1">
      <stop stopColor="#525b82"/><stop offset=".13" stopColor="#394265"/><stop offset=".7" stopColor="#232b48"/><stop offset="1" stopColor="#161931"/>
    </linearGradient>
    <linearGradient id="factory-deck" x2="0" y2="1">
      <stop stopColor="#363e61"/><stop offset="1" stopColor="#59608a"/>
    </linearGradient>
    <linearGradient id="factory-beam" x2="0" y2="1">
      <stop stopColor="#85ddff" stopOpacity=".25"/><stop offset="1" stopColor="#7cabff" stopOpacity="0"/>
    </linearGradient>
    <linearGradient id="factory-wheel" x2="0" y2="1">
      <stop stopColor="#98a4cc"/><stop offset=".18" stopColor="#626e99"/><stop offset="1" stopColor="#282f4f"/>
    </linearGradient>
    <pattern id="factory-caution" width="22" height="22" patternUnits="userSpaceOnUse" patternTransform="skewX(-31)">
      <rect width="22" height="22" fill="#222338"/><rect width="11" height="22" fill="#f3ae4c"/>
    </pattern>
    <pattern id="factory-tread" y="340" width="56" height="30" patternUnits="userSpaceOnUse">
      <rect width="56" height="30" fill="#373e59"/>
      <path d="M5 0v30" stroke="#1b2038" strokeWidth="4"/><path d="M8 0v30" stroke="#505a80" strokeWidth="2"/>
      <path d="M27 8l7 7-7 7" fill="none" stroke="#7b86ac" strokeWidth="4"/>
    </pattern>
    <pattern id="factory-rolls" y="374" width="56" height="44" patternUnits="userSpaceOnUse">
      <circle cx="28" cy="22" r="20" fill="url(#factory-wheel)" stroke="#070b1a" strokeWidth="3"/>
      <circle cx="28" cy="22" r="12" fill="#222940" stroke="#111529" strokeWidth="3"/>
      <circle cx="28" cy="22" r="6" fill="#606992" stroke="#090e21" strokeWidth="2"/>
      <path d="M15 15q5-9 16-8" stroke="#a3aace" opacity=".55" fill="none" strokeWidth="2"/>
    </pattern>
    <pattern id="factory-grate" width="10" height="8" patternUnits="userSpaceOnUse">
      <path stroke="#12172d" strokeWidth="4" d="M0 4h10"/>
    </pattern>
    <g id="factory-spark" fill="#dfebff"><path d="M0-6 1-1 5 0 1 1 0 6-1 1-5 0-1-1Z"/></g>
    <g id="factory-light">
      <path d="M-54 9h108l65 150h-238z" fill="url(#factory-beam)"/>
      <rect x="-68" y="-6" width="136" height="20" rx="6" fill="#303955" stroke="#0a1125" strokeWidth="4"/>
      <rect x="-56" y="5" width="112" height="10" rx="4" fill="#74d2fc" style={{ filter: 'drop-shadow(0 0 9px #57ccff)' }}/>
      <rect x="-53" y="6" width="106" height="6" rx="3" fill="#ddfaff"/>
    </g>
    <g id="factory-pillar" stroke="#0e122a" strokeWidth="4">
      <path d="M-19 0h38v65l-8 29v70l13 42v58h-48v-58l13-42V94l-8-29z" fill="#334266"/>
      <path d="M-8 0H8v65L2 92v78l10 35H-3l-5-25z" fill="#1c233f" stroke="none"/>
      <rect x="-28" y="187" width="56" height="75" rx="7" fill="url(#factory-steel)"/>
      <rect x="-16" y="202" width="32" height="32" rx="4" fill="url(#factory-grate)" strokeWidth="2"/>
      <path stroke="#617393" strokeWidth="2" d="M11 68 5 92v68l7 18"/>
    </g>
    <g id="factory-crane" stroke="#0b0e22" strokeWidth="4">
      <g className="hook">
        <path d="M-7-65V94M7-65V94" strokeWidth="6"/>
        <path d="M-6-64V95M8-64V95" stroke="#607096" strokeWidth="2"/>
        <path d="M-13 104l-18 17 4 22 9 2-1-19 16-11m16-11 18 17-4 22-9 2 1-19-16-11" fill="#8892b1"/>
        <path d="M-17 84h34v23l-7 7h-20l-7-7z" fill="#4a5374"/>
        <rect x="-20" y="90" width="40" height="13" rx="3" fill="url(#factory-caution)" strokeWidth="3"/>
        <path d="M-6 108H6" stroke="#171e34" strokeWidth="2"/>
      </g>
      <path d="M-40 14h80v23L26 51h-52L-40 37z" fill="url(#factory-steel)"/>
      <rect x="-24" y="31" width="48" height="12" rx="3" fill="url(#factory-caution)" strokeWidth="3"/>
    </g>
    <g id="factory-terminal" stroke="#090e22" strokeWidth="4">
      <path fill="#243254" d="M-7 41h14v40H-7z"/>
      <rect x="-43" y="-6" width="86" height="63" rx="7" fill="#465173"/>
      <rect x="-36" y="1" width="72" height="43" rx="4" fill="#09223f" strokeWidth="3"/>
      <g fill="none" strokeWidth="3">
        <path stroke="#47b8eb" d="M-27 10h13m7 0H8M-26 18h5m5 0H0M-28 33h12l5-6 7 9 6-8 5 5h20"/>
        <path className="shine" stroke="#5bf7fc" d="M15 10h9M4 18h8m6 0h8M-31 50h14"/>
        <path stroke="#181d34" d="M23 50h6"/>
      </g>
    </g>
    <g id="factory-side">
      <g stroke="#0d1226" strokeWidth="4">
        <path d="M0 0h174v60l-38 36v91l29 28v49H0" fill="#252c49"/>
        <path d="M0 25h140v26l-34 34v120l27 34H0" fill="#14192f"/>
        <path d="M22 0v87q0 17 16 17h17q18 0 18 16v122" fill="none" strokeWidth="23"/>
        <path d="M22 0v87q0 17 16 17h17q18 0 18 16v122" fill="none" stroke="#536080" strokeWidth="15"/>
        <path d="M19 0v87q0 21 18 21h17q16 0 16 13v120" fill="none" stroke="#8491ad" strokeWidth="3"/>
        <path d="M0 161h16q17 0 17 16v86" fill="none" strokeWidth="27"/>
        <path d="M0 161h16q17 0 17 16v86" fill="none" stroke="#745068" strokeWidth="19"/>
        <path d="M0 155h13q24 0 24 24v68" fill="none" stroke="#ae787d" strokeWidth="3"/>
        <rect x="7" y="60" width="30" height="11" rx="3" fill="#38415c"/>
        <rect x="16" y="193" width="34" height="14" rx="3" fill="#38415c"/>
        <path d="M82 0v53L63 73" fill="none" strokeWidth="18"/>
        <path d="M82 0v53L63 73" fill="none" stroke="#394462" strokeWidth="11"/>
        <path d="M190 0v57l-35 47v78l44 46v42h-51v-39l-37-35V89l41-45V0" fill="url(#factory-steel)"/>
        <path d="M183 32v24l-34 44v77" stroke="#6776a5" strokeWidth="3" fill="none"/>
        <rect x="122" y="104" width="20" height="62" rx="7" fill="#232e50"/>
        <path stroke="#69ceff" d="M132 113v42" style={{ filter: 'drop-shadow(0 0 6px #38bffa)' }}/>
        <rect x="-15" y="224" width="90" height="68" rx="5" fill="#333e5f"/>
        <path d="M0 236h63v44H0" fill="url(#factory-grate)" strokeWidth="2"/>
        <path stroke="#faac56" d="M12 231h8m7 0h8"/>
      </g>
      <path d="M40 11q47 103 150 41Q297 4 378 27M-5 46Q94 4 212 59T437 20" fill="none" stroke="#0a0e20" strokeWidth="6"/>
      <path d="M92 13q112 116 199 8" stroke="#12152c" strokeWidth="4" fill="none"/>
    </g>
    <g id="factory-parcel" stroke="#100f22" strokeWidth="4">
      <ellipse cx="0" cy="4" rx="49" ry="6" fill="#090d1d" opacity=".56" stroke="none"/>
      <path d="M-38-48l10-12h56l10 12v47h-76z" fill="#ffd391"/>
      <path d="M-38-48h76v47h-76z" fill="#ce824e"/>
      <path d="M-35-45h70v30l-6 7h-64z" stroke="none" fill="#eda35e"/>
      <path d="M-35-45h68" stroke="#ffc37b" strokeWidth="3"/>
      <path d="M-9-46V-28l5-3 5 3 6-3 3 2v-17z" fill="#ffda92" stroke="none"/>
      <path d="M-8-51l2-7H6l2 7" fill="#fff1be" stroke="none"/>
      <rect x="8" y="-23" width="22" height="14" rx="2" fill="#ffefce" stroke="none"/>
      <path stroke="#574355" strokeWidth="1.7" d="M12-20v6m4-6v6m3-6v6m2-6v6m5-6v6"/>
      <path d="M-30-13v-9l-3 3m3-3 3 3m6 6v-9l-3 3m3-3 3 3" fill="none" stroke="#804638" strokeWidth="2.2"/>
    </g>
  </defs>
);

const stars = Array.from({ length: 190 }, (_, i) => {
  const x = 160 + (i * 337) % 1080;
  const y = 31 + Math.floor(88 * (1 + Math.sin(i * 181)));
  return i % 17 ? <circle key={i} cx={x} cy={y} r={.6 + i % 5 * .25} fill="#dae5ff" opacity={.35 + i % 6 * .1}/>
    : <use key={i} href="#factory-spark" x={x} y={y} className="shine" style={{ animationDelay: `-${i % 5}s` }}/>;
});

const backdrop = (
  <g>
    {/* Observation window and the orbital night sky */}
    <rect width="1400" height="270" fill="url(#factory-space)"/>
    <ellipse cx="390" cy="109" rx="330" ry="143" fill="url(#factory-nebula)"/>
    <ellipse cx="938" cy="215" rx="490" ry="146" fill="url(#factory-nebula)" opacity=".8"/>
    {stars}
    <path className="star" d="M920 59l70-23" stroke="#bce3ff" strokeWidth="2"/>
    <g transform="translate(294 120) rotate(-23)">
      <circle r="49" fill="url(#factory-planet)"/>
      <path d="M-39-29q46 8 73-6M-29-39q24 6 49-4" stroke="#e1aeff" strokeWidth="5" opacity=".38" fill="none"/>
      <path d="M-47 8q51 12 93-3M-34 27q43 7 72-3" stroke="#5439ae" strokeWidth="6" opacity=".62" fill="none"/>
      <path d="M-47-10C-164 4 138 37 84 1Q79-5 48-9C100 7-1 6-34 1Q-71-3-47-10" fill="#e2bbff"/>
      <path d="M-59-11C-194 16 192 36 83-6" fill="none" stroke="#c589f9" strokeWidth="2.5"/>
    </g>
    <g transform="translate(1113 126)">
      <circle r="31" fill="url(#factory-moon)"/>
      <path d="M-26-17a31 31 0 0 1 33-13" fill="none" stroke="#95e6ff" strokeWidth="2"/>
      <g opacity=".35" fill="#252c74"><circle cx="-10" cy="-13" r="5"/><circle cx="-17" cy="-5" r="2"/><circle cx="6" cy="9" r="10"/><circle cx="15" cy="-2" r="3"/></g>
    </g>
    <g fill="none" stroke="#8ac4ff" opacity=".4">
      <path d="M149 241Q695 76 1291 232" strokeWidth="5"/>
      <path d="M149 234Q695 68 1291 225" strokeWidth="2"/>
    </g>
    <path d="M149 245Q695 80 1291 236v32H149z" fill="#4666ac"/>
    <path d="M149 245Q695 80 1291 236" fill="none" stroke="#b2ecff" strokeWidth="5" style={{ filter: 'drop-shadow(0 0 7px #74edff)' }}/>
    <path d="M165 249l106-24 47 7 133-33 42 13 69-22 36 13 131-25 34 15 91-6 72 26 50-16 84 30 39-12 131 30v28H165Z" fill="#393c7b"/>
    <path d="M354 253 469 37h30L386 253zm47 0L516 37h8L414 253zm540 0 112-216h44L982 253z" fill="#cfceff" opacity=".045"/>
    {/* Rear console, gantry and cabling */}
    <path stroke="#0c1226" strokeWidth="6" fill="url(#factory-steel)" d="M0 216h1400v54H0z"/>
    <path d="M0 223h1400M0 254h1400" stroke="#6574a1" strokeWidth="3"/>
    <path d="M0 232h1400m-1400 7h1400" stroke="#141932" strokeWidth="5" strokeDasharray="36 9"/>
    <use href="#factory-pillar" x="420"/><use href="#factory-pillar" x="700"/><use href="#factory-pillar" x="980"/>
    <use href="#factory-side"/><use href="#factory-side" transform="translate(1400) scale(-1 1)"/>
    <use href="#factory-terminal" transform="translate(261 178) scale(.93)"/>
    <use href="#factory-terminal" transform="translate(829 185) scale(.91)"/>
    <use href="#factory-terminal" transform="translate(1165 183) scale(.84)"/>
    <g stroke="#0b0f23" fill="none">
      <path d="M380 0Q483 93 614 12M612 4Q797 115 922 0M919 10q41 81 173 5" strokeWidth="6"/>
      <path d="M681 5Q824 116 904 15M512 24q47 80 134-4" strokeWidth="3"/>
    </g>
    <use href="#factory-crane" x="554"/>
    <use href="#factory-crane" transform="translate(901 -22) scale(.77)"/>
    <rect y="-9" width="1400" height="34" fill="url(#factory-steel)" stroke="#090d20" strokeWidth="5"/>
    <path stroke="#101628" strokeWidth="9" d="M0 10h1400"/>
    <path stroke="#313d62" strokeWidth="4" d="M0 8h1400"/>
    <path stroke="#4a5678" strokeWidth="20" strokeDasharray="8 102" d="M18 10h1400"/>
    <use href="#factory-light" x="140" y="20"/><use href="#factory-light" x="420" y="20"/>
    <use href="#factory-light" x="700" y="20"/><use href="#factory-light" x="980" y="20"/><use href="#factory-light" x="1260" y="20"/>
    {/* Deck */}
    <rect y="263" width="1400" height="94" fill="url(#factory-deck)" stroke="#11162b" strokeWidth="5"/>
    <path d="M0 274h1400M0 300h1400M0 330h1400M71 264l-57 86m238-86-44 86m224-86-27 86m206-86-10 86m188-86 10 86m170-86 27 86m153-86 44 86m136-86 57 86" stroke="#242b49" strokeWidth="3"/>
    <path d="M0 277h1400M0 303h1400M0 333h1400" stroke="#7581a5" strokeWidth="1.5"/>
    <path d="M0 323h1400" stroke="#cc9d54" strokeWidth="5" strokeDasharray="38 12" opacity=".75"/>
  </g>
);

const conveyor = (
  <g>
    {/* Conveyor */}
    <rect y="338" width="1400" height="104" fill="#0c0f1f"/>
    <rect y="374" width="1400" height="44" fill="url(#factory-rolls)" style={{ transform: 'translateY(-1px)' }}/>
    <path d="M0 336h1400M0 371h1400M0 419h1400" stroke="#090d21" strokeWidth="9"/>
    <path d="M0 336h1400M0 371h1400M0 419h1400" stroke="#4a5276" strokeWidth="4"/>
    <path d="M0 370h1400M0 418h1400" stroke="#8995bd" strokeWidth="1.5"/>
    {Array.from({ length: 6 }, (_, i) => (
      <g key={i} transform={`translate(${280 * i} 371)`}>
        <path d="M-34 0h68l-8 49h-52z" fill="url(#factory-steel)" stroke="#080e1f" strokeWidth="4"/>
        <rect x="-18" y="11" width="36" height="27" rx="4" fill="url(#factory-caution)" stroke="#101427" strokeWidth="3"/>
        <path d="M-25 7h1m48 0h1" stroke="#b2b6d9" strokeWidth="4"/>
      </g>
    ))}
  </g>
);

// The elapsed timers update every second. Only repaint a bay when one of its robots changes.
const Bay = memo(function Bay({ offset, robots }: { offset: number; robots: Robot[] }) {
  return (
    <svg x={offset * 280} width="1400" height="440" overflow="hidden">
      {backdrop}
      {robots.map((robot, index) => <Worker key={index} index={index} robot={robot}/>)}
      {conveyor}
      {robots.map(({ look, state }, index) => (
        <path key={index} d={`M${280 * index + 112} 431h56`} stroke={state === 'idle' ? '#475569' : crew[look]!.paint} strokeWidth="5"/>
      ))}
    </svg>
  );
}, (a, b) => a.offset === b.offset && JSON.stringify(a.robots) === JSON.stringify(b.robots));

export function FactoryArt({ robots }: { robots: Robot[] }) {
  return (
    <svg className="af-line-art" viewBox={`0 0 ${280 * robots.length} 440`} aria-hidden="true">
      {definitions}
      {Array.from({ length: Math.ceil(robots.length / BAY_SIZE) }, (_, i) => (
        <Bay key={i} offset={i * BAY_SIZE} robots={robots.slice(i * BAY_SIZE, (i + 1) * BAY_SIZE)}/>
      ))}
      {/* One moving strip across all bays, including one extra station for the wrap. */}
      <g className="cargo">
        <rect x="-280" y="340" width={280 * (robots.length + 1)} height="27" fill="url(#factory-tread)"/>
        {Array.from({ length: robots.length + 2 }, (_, i) => (
          <use key={i} href="#factory-parcel" x={(i - 1) * 280} y="352"/>
        ))}
      </g>
    </svg>
  );
}
