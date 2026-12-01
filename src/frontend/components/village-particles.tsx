import { useEffect, useState, type CSSProperties } from 'react';
import { useMediaQuery } from '@/hooks/use-media-query';
import './village-particles.css';

function paperPositions(count: number, distant: boolean): CSSProperties[] {
  return Array.from({ length: count }, (_, i) => {
    const duration = (distant ? 23 : 12) + i % 6;
    return {
      left: `${5 + i * 37 % 87}%`,
      top: `${9 + i * 29 % 82}%`,
      '--paper-size': `${(distant ? 3 : 6) + i % (distant ? 4 : 7)}px`,
      '--paper-angle': `${i * 47 % 160 - 80}deg`,
      '--paper-duration': `${duration}s`,
      '--paper-delay': `-${(i * 7 + 2) % duration}s`,
    } as CSSProperties;
  });
}

const distantPaper = paperPositions(6, true);
const portraitPetals = paperPositions(16, false);

export function VillageParticles({ layer = 'village' }: { layer?: 'village' | 'portrait' }) {
  const mobile = useMediaQuery('(max-width: 639px)');
  const [paused, setPaused] = useState(document.hidden);
  useEffect(() => {
    const update = () => setPaused(document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const portrait = layer === 'portrait';
  // On phones the landscape and the closer petals share the clipped portrait scene.
  if (mobile && !portrait) return null;
  return (
    <div className={`village-wind village-wind--${layer}`} aria-hidden="true" data-paused={paused || undefined}>
      {(!portrait || mobile) && <>
        <div className="village-sunbeams"><span /><span />{!mobile && <span />}</div>
        <div className="village-wind-distance">
          {distantPaper.slice(0, mobile ? 3 : 6).map((style, i) => <i key={i} style={style} />)}
        </div>
      </>}
      {portrait && <div className="village-wind-petals">
        {portraitPetals.slice(0, mobile ? 8 : 16).map((style, i) => <i key={i} style={style} />)}
      </div>}
    </div>
  );
}
