import { useEffect, useRef, useState } from 'react';
import { PaperButterfly } from '@/components/konan-portrait';
import './konan-paper-trick.css';

const lines = [
  '纸蝶振翅，风正吹向光明的火影岩',
  '以纸为翼，守护这份不凋的和平之花',
  '微风已至，愿你的木叶之行如愿以偿',
];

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
  const [line, setLine] = useState<number | null>(null);
  const [effect, setEffect] = useState<'flight' | 'glow' | null>(null);
  const nextLine = useRef(0);
  const readyAt = useRef(0);
  const flightTimer = useRef<number>(undefined);
  const lineTimer = useRef<number>(undefined);

  useEffect(() => () => {
    window.clearTimeout(flightTimer.current);
    window.clearTimeout(lineTimer.current);
  }, []);

  function release() {
    const now = performance.now();
    if (now < readyAt.current) return;
    readyAt.current = now + 1500;
    window.clearTimeout(flightTimer.current);
    window.clearTimeout(lineTimer.current);
    setLine(nextLine.current);
    nextLine.current = (nextLine.current + 1) % lines.length;
    setEffect(window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'glow' : 'flight');
    flightTimer.current = window.setTimeout(() => setEffect(null), 1400);
    lineTimer.current = window.setTimeout(() => setLine(null), 2800);
  }

  return (
    <div className="konan-trick" data-effect={effect ?? undefined}>
      <button className="konan-butterfly-trigger" type="button" aria-label="轻触小南指尖的纸蝶" onClick={release} />
      {effect === 'flight' && <ButterflyFlock />}
      <div className="konan-whisper-region" role="status" aria-atomic="true">
        {line !== null && <span key={line} className="konan-whisper">{lines[line]}</span>}
      </div>
    </div>
  );
}
