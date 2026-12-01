import { useEffect, useState, type CSSProperties } from 'react';
import { useMediaQuery } from '@/hooks/use-media-query';
import { registrationGroup } from './registration-notice';
import { KonanPaperTrick, PaperButterfly } from './konan-paper-trick';
import './village-scene.css';

const petals = Array.from({ length: 7 }, (_, i) => ({
  left: 5 + ((i * 53) % 90),
  size: 6 + ((i * 31) % 8),
  dur: 7 + ((i * 23) % 6),
  delay: -((i * 41) % 12),
  rot: (i * 83) % 360,
  sway: 30 + ((i * 47) % 90),
  op: 0.5 + ((i * 19) % 30) / 100,
}));

function RegistrationMessage({ lines, reduced }: { lines: readonly string[]; reduced: boolean }) {
  const [position, setPosition] = useState({ index: 0, length: 0 });
  useEffect(() => {
    if (reduced || !lines.length) return;
    let index = 0, length = 0, deleting = false;
    let timeout: number;
    function advance() {
      const line = lines[index];
      length += deleting ? -1 : 1;
      length = Math.max(0, Math.min(length, line.length));
      setPosition({ index, length });
      let wait = deleting ? 22 : 65;
      if (!deleting && length === line.length) {
        deleting = true;
        wait = 2600;
      } else if (deleting && length === 0) {
        deleting = false;
        index = (index + 1) % lines.length;
        wait = 65;
      }
      timeout = window.setTimeout(advance, wait);
    }
    const visibility = () => {
      window.clearTimeout(timeout);
      if (!document.hidden) timeout = window.setTimeout(advance, 65);
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => { window.clearTimeout(timeout); document.removeEventListener('visibilitychange', visibility); };
  }, [lines, reduced]);
  const line = lines[reduced ? 0 : position.index] ?? lines[0] ?? '';
  return <span className="bubble-message">
    <span aria-hidden="true">{reduced ? line : line.slice(0, position.length)}<span className="bubble-caret" /></span>
    <span className="sr-only">{line}</span>
  </span>;
}

export function MobileVillageHero({ messages }: { messages: readonly string[] }) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  return <section className="konan-scene" aria-label="小南立绘">
    <div className="konan-bubble" role="note" aria-label="注册须知">
      <span className="bubble-heading">注册须知</span>
      <RegistrationMessage lines={messages} reduced={reduced} />
      <span className="bubble-group">QQ 群 <strong>{registrationGroup}</strong></span>
    </div>
    <div className="konan-figure">
      <img className="konan-img" src="/images/konan-cel.webp" alt="" width="1024" height="1536" draggable={false} />
      <span className="konan-butterfly" aria-hidden="true">
        <svg viewBox="-56 -64 112 102" focusable="false"><PaperButterfly /></svg>
      </span>
      <span className="konan-petals" aria-hidden="true">
        {petals.map((p, i) => <i key={i} className="petal" style={{
          left: `${p.left}%`, '--still-top': `${10 + (i * 37) % 80}%`,
          '--size': `${p.size}px`, '--dur': `${p.dur}s`, '--delay': `${p.delay}s`,
          '--rot': `${p.rot}deg`, '--sway': `${p.sway}px`, '--op': p.op,
        } as CSSProperties} />)}
      </span>
      <KonanPaperTrick />
    </div>
  </section>;
}
