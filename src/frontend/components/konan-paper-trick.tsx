import { useEffect, useRef, useState, type CSSProperties } from 'react';
import './konan-paper-trick.css';

export function PaperButterfly() {
  return <>
    <g className="konan-butterfly-wing konan-butterfly-wing-left">
      <path d="M0 0L-54-62-47-7-23 12Z" fill="#faf5ef" stroke="#978aa4" strokeWidth="2" />
      <path d="M0 0L-54-62-23 12Z" fill="#d9d0df" />
      <path d="M0 0L-31 22-10 34Z" fill="#eee6f2" stroke="#978aa4" strokeWidth="2" />
    </g>
    <g className="konan-butterfly-wing konan-butterfly-wing-right">
      <path d="M0 0L54-62 47-7 23 12Z" fill="#fffaf4" stroke="#978aa4" strokeWidth="2" />
      <path d="M0 0L54-62 23 12Z" fill="#e2d9e7" />
      <path d="M0 0L31 22 10 34Z" fill="#f6eef7" stroke="#978aa4" strokeWidth="2" />
    </g>
    <path d="M0-8 3 4 0 18-3 4Z" fill="#88778f" />
  </>;
}

// Each path starts at the fingertip, the origin of the flock's viewBox.
const flights = [
  { path: 'M0 0 C-12 -32 -54 5 -85 -24 S-210 -112 -325 -95', size: .18, tilt: -20 },
  { path: 'M0 0 C-22 5 -20 -48 -72 -50 S-161 -122 -248 -145', size: .15, tilt: 12 },
  { path: 'M0 0 C-10 -38 -69 -12 -95 -42 S-218 -88 -290 -134', size: .21, tilt: -9 },
  { path: 'M0 0 C12 -29 -48 -61 -75 -49 S-169 -49 -230 -104', size: .17, tilt: 19 },
  { path: 'M0 0 C-20 -12 -60 12 -104 -10 S-207 -55 -340 -67', size: .20, tilt: -24 },
  { path: 'M0 0 C16 -32 -12 -65 -49 -72 S-127 -172 -190 -147', size: .14, tilt: 9 },
  { path: 'M0 0 C-2 -21 -45 -7 -96 -30 S-194 -117 -273 -110', size: .17, tilt: -12 },
];

const shards = [20, 80, 140, 200, 260, 320];

function ButterflyFlock() {
  return (
    <svg className="konan-flock" viewBox="-360 -160 360 160" aria-hidden="true" focusable="false">
      {flights.map(({ path, size, tilt }, index) => (
        <g key={path} className="konan-flight" style={{ animationDelay: `${index * 22}ms` }}>
          <animateMotion path={path} begin={`${index * 0.022}s`} dur="1.26s" fill="freeze" />
          <g transform={`rotate(${tilt}) scale(${size})`}><PaperButterfly /></g>
        </g>
      ))}
    </svg>
  );
}

export function KonanPaperTrick() {
  const [effect, setEffect] = useState<{ startedAt: number; phase: 'flight' | 'afterglow' | 'glow' } | null>(null);
  const readyAt = useRef(0);
  const flightTimer = useRef<number>(undefined);
  const glowTimer = useRef<number>(undefined);

  useEffect(() => () => {
    window.clearTimeout(flightTimer.current);
    window.clearTimeout(glowTimer.current);
  }, []);

  function release() {
    const now = performance.now();
    if (now < readyAt.current) return;
    readyAt.current = now + 1500;
    window.clearTimeout(flightTimer.current);
    window.clearTimeout(glowTimer.current);
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setEffect({ startedAt: now, phase: reducedMotion ? 'glow' : 'flight' });
    if (!reducedMotion) {
      flightTimer.current = window.setTimeout(() => setEffect({ startedAt: now, phase: 'afterglow' }), 1400);
    }
    glowTimer.current = window.setTimeout(() => setEffect(null), reducedMotion ? 600 : 2200);
  }

  return (
    <div className="konan-trick" data-effect={effect?.phase}>
      <button className="konan-butterfly-trigger" type="button" aria-label="轻触小南指尖的纸蝶" onClick={release} />
      {effect && effect.phase !== 'glow' && (
        <div key={effect.startedAt} className="konan-effects" aria-hidden="true">
          <div className="konan-afterglow"><i /><i /><i /><i /></div>
          {effect.phase === 'flight' && <>
            <div className="konan-burst">
              {shards.map(angle => <i key={angle} style={{ '--shard-angle': `${angle}deg` } as CSSProperties} />)}
            </div>
            <ButterflyFlock />
          </>}
        </div>
      )}
    </div>
  );
}
