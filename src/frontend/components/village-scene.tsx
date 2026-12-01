import { useEffect, useRef, type CSSProperties } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";
import { SceneEffects } from "./scene-effects";
import './village-scene.css';

export { SceneEffects };

interface PetalSpec {
  left: number;
  size: number;
  dur: number;
  delay: number;
  rot: number;
  sway: number;
  op: number;
}

function makePetals(count: number, far: boolean): PetalSpec[] {
  return Array.from({ length: count }, (_, i) => ({
    left: (i * 67 + 13) % 100,
    size: (far ? 4 : 8) + ((i * 37) % (far ? 5 : 9)),
    dur: (far ? 16 : 9) + ((i * 29) % (far ? 9 : 7)),
    delay: -((i * 53) % 23),
    rot: (i * 97) % 360,
    sway: 40 + ((i * 61) % 140),
    op: far ? 0.3 + ((i * 13) % 20) / 100 : 0.55 + ((i * 17) % 30) / 100,
  }));
}

const farPetals = makePetals(10, true);
const nearPetals = makePetals(9, false);

const clouds = [
  { left: "8%", top: "16%", width: "34rem", height: "12rem", delay: "0s" },
  { left: "48%", top: "8%", width: "42rem", height: "14rem", delay: "-18s" },
  { left: "66%", top: "30%", width: "30rem", height: "10rem", delay: "-33s" },
  { left: "22%", top: "42%", width: "26rem", height: "9rem", delay: "-45s" },
];

const beams = [
  { left: "44%", width: "5rem", delay: "0s" },
  { left: "62%", width: "7rem", delay: "-3s" },
  { left: "84%", width: "9rem", delay: "-6s" },
];

function petalStyle(p: PetalSpec): CSSProperties {
  return {
    left: `${p.left}%`,
    "--still-top": `${(p.rot * 3 + 15) % 94}%`,
    "--size": `${p.size}px`,
    "--dur": `${p.dur}s`,
    "--delay": `${p.delay}s`,
    "--rot": `${p.rot}deg`,
    "--sway": `${p.sway}px`,
    "--op": p.op,
  } as CSSProperties;
}

/** 木叶村背景：图片慢速推拉 + 鼠标视差分层 + 漂浮云雾 + 神光 + 两层纸瓣。 */
export function VillageBackdrop() {
  const shellRef = useRef<HTMLDivElement>(null);
  const parallax = useMediaQuery("(pointer: fine) and (prefers-reduced-motion: no-preference)");
  const raf = useRef(0);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const visibility = () => { shell.toggleAttribute('data-paused', document.hidden); };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    const onMove = (e: PointerEvent) => {
      if (!parallax || document.hidden || e.pointerType === 'touch') return;
      cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(() => {
        const px = e.clientX / window.innerWidth - 0.5;
        const py = e.clientY / window.innerHeight - 0.5;
        shell.style.setProperty("--px", px.toFixed(3));
        shell.style.setProperty("--py", py.toFixed(3));
        shell.toggleAttribute('data-parallax', true);
      });
    };
    if (parallax) window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      cancelAnimationFrame(raf.current);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener('visibilitychange', visibility);
      shell.removeAttribute('data-parallax');
      shell.style.removeProperty('--px');
      shell.style.removeProperty('--py');
    };
  }, [parallax]);

  return (
    <div ref={shellRef} className="village-backdrop prototype-backdrop" aria-hidden="true">
      <div className="backdrop-layer backdrop-layer--bg">
        <picture>
          <source media="(max-width: 639px)" srcSet="/images/konoha-background-mobile.webp" />
          <img src="/images/konoha-background.webp" alt="" width="1536" height="1024" fetchPriority="high" />
        </picture>
      </div>
      <div className="backdrop-layer backdrop-layer--clouds">
        {clouds.map((c, i) => (
          <span
            key={i}
            className="cloud-blob"
            style={{ left: c.left, top: c.top, width: c.width, height: c.height, animationDelay: c.delay }}
          />
        ))}
      </div>
      <div className="backdrop-layer backdrop-layer--beams">
        {beams.map((b, i) => (
          <span key={i} className="sunbeam" style={{ left: b.left, width: b.width, animationDelay: b.delay }} />
        ))}
      </div>
      <div className="backdrop-layer backdrop-layer--petals-far">
        {farPetals.map((p, i) => (
          <i key={i} className="petal petal--far" style={petalStyle(p)} />
        ))}
      </div>
      <div className="backdrop-layer backdrop-layer--petals-near">
        {nearPetals.map((p, i) => (
          <i key={i} className="petal" style={petalStyle(p)} />
        ))}
      </div>
    </div>
  );
}


export function QuoteTicker({ quotes }: { quotes: readonly string[] }) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  if (!quotes.length) return null;
  return <aside className="quote-ticker" aria-label="火影忍者台词" tabIndex={reduced ? 0 : undefined}>
    <div className="quote-track">
      {quotes.map((line, i) => <span key={i} className="quote-item">{line}</span>)}
      {quotes.map((line, i) => <span key={i} className="quote-item" aria-hidden="true">{line}</span>)}
    </div>
  </aside>;
}
