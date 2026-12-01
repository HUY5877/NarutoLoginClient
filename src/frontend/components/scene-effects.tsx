import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";
import { ChakraCursor } from "./chakra-cursor";

interface Burst {
  id: number;
  items: ShurikenSpec[];
  x: number;
  y: number;
}

interface ShurikenSpec {
  tx: number;
  ty: number;
  rot: string;
  sz: number;
  delay: number;
}

function specs(count: number): ShurikenSpec[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * Math.PI * 2 + Math.random() * 0.6;
    const dist = 90 + Math.random() * 150;
    return {
      tx: Math.cos(angle) * dist,
      ty: Math.sin(angle) * dist - 40,
      rot: `${(Math.random() - 0.5) * 720}deg`,
      sz: 14 + Math.random() * 22,
      delay: Math.random() * 0.08,
    };
  });
}

/** 纸手里剑与光环只出现在触发位置，不截获鼠标或触屏操作。 */
function PaperBurst({ burst }: { burst: Burst }) {
  return (
    <div className="burst-layer" aria-hidden="true">
      <span className="burst-flash" style={{ left: burst.x, top: burst.y }} />
      <span className="burst-ring" style={{ left: burst.x, top: burst.y }} />
      {burst.items.map((s, i) => (
        <span
          key={`${burst.id}-${i}`}
          className="burst-shuriken"
          style={
            {
              left: burst.x,
              top: burst.y,
              "--tx": `${s.tx}px`,
              "--ty": `${s.ty}px`,
              "--rot": s.rot,
              "--sz": `${s.sz}px`,
              animationDelay: `${s.delay}s`,
            } as CSSProperties
          }
        >
          <img src="/icons/shuriken.svg" alt="" />
        </span>
      ))}
    </div>
  );
}


const excluded = [
  'button', 'a', 'input', 'select', 'textarea', 'label', 'header', '[role="dialog"]', '[role="menu"]',
  '.workbench', '.workbench-wrap', '.main-task-tabs', '.site-achievement', '.konan-scene', '.quote-ticker',
].join(',');

export function SceneEffects() {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [burst, setBurst] = useState<Burst | null>(null);
  const nextId = useRef(0);
  useEffect(() => {
    if (reduced) { setBurst(null); return; }
    let timeout: number | undefined;
    function click(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return;
      const target = event.target;
      if (!target.closest('.village-main') && !target.matches('.login-shell') || target.closest(excluded)) return;
      window.clearTimeout(timeout);
      const id = ++nextId.current;
      setBurst({ id, x: event.clientX, y: event.clientY, items: specs(12) });
      timeout = window.setTimeout(() => setBurst(current => current?.id === id ? null : current), 1050);
    }
    window.addEventListener('click', click);
    return () => {
      window.removeEventListener('click', click);
      window.clearTimeout(timeout);
    };
  }, [reduced]);
  return <><ChakraCursor />{!reduced && burst && <PaperBurst key={burst.id} burst={burst} />}</>;
}
