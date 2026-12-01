import { useEffect, useId, useRef, useState } from 'react';
import { useMediaQuery } from '@/hooks/use-media-query';
import './site-achievement.css';

const refreshDelay = 60_000;
const requestTimeout = 5_000;
const achievementNumber = new Intl.NumberFormat('zh-CN');

function useAnimatedCount(target: number | null) {
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const lastValue = useRef(0);
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (target === null) {
      lastValue.current = 0;
      setValue(0);
      return;
    }
    const start = lastValue.current;
    if (reducedMotion || target <= start) {
      lastValue.current = target;
      setValue(target);
      return;
    }
    const startedAt = performance.now();
    let frame: number;
    function tick(now: number) {
      const progress = Math.min(1, (now - startedAt) / 1800);
      const next = Math.round(start + (target! - start) * (1 - (1 - progress) ** 3));
      lastValue.current = next;
      setValue(next);
      if (progress < 1) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, reducedMotion]);
  return reducedMotion && target !== null ? target : value;
}

export function SiteAchievement() {
  const titleId = useId();
  const [requestCount, setRequestCount] = useState<number | null>(null);

  useEffect(() => {
    let disposed = false;
    let inFlight: AbortController | undefined;
    let interval: number | undefined;
    let timeout: number | undefined;

    async function refresh() {
      if (disposed || inFlight || document.visibilityState !== 'visible') return;
      const controller = new AbortController();
      inFlight = controller;
      timeout = window.setTimeout(() => controller.abort(), requestTimeout);
      try {
        const response = await fetch('/api/achievements', {
          credentials: 'omit', cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Achievement statistics unavailable');
        const body: unknown = await response.json();
        const total = body && typeof body === 'object' && 'totalRequests' in body ? body.totalRequests : null;
        if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
          throw new Error('Invalid achievement total');
        }
        if (!disposed) setRequestCount(total);
      } catch {
        if (!disposed) setRequestCount(null);
      } finally {
        window.clearTimeout(timeout);
        inFlight = undefined;
      }
    }

    function refreshWhenVisible() {
      window.clearInterval(interval);
      if (disposed || document.visibilityState !== 'visible') return;
      void refresh();
      interval = window.setInterval(refresh, refreshDelay);
    }

    // The first development StrictMode setup is cleaned up before the microtask runs.
    queueMicrotask(refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
      window.clearTimeout(timeout);
      inFlight?.abort();
    };
  }, []);

  const displayCount = useAnimatedCount(requestCount);
  const total = requestCount === null ? null : achievementNumber.format(requestCount);
  return (
    <section className="site-achievement" aria-labelledby={titleId} data-status={total === null ? 'loading' : 'ready'}>
      <img className="site-achievement-avatar" src="/images/konan-achievement.webp?v=98b569de" alt="" width="42" height="42" />
      <h2 id={titleId}>全站成就</h2>
      <div className="site-achievement-counter" aria-live="polite" aria-atomic="true">
        {total !== null ? <>
          <span className="site-achievement-label">累计申请</span>
          <span className="site-achievement-value" data-long={total.length > 10 ? '' : undefined}>
            <strong aria-hidden="true">{achievementNumber.format(displayCount)}</strong>
            <span className="sr-only">{total}</span> <span>次</span>
          </span>
        </> : <>
          <span className="site-achievement-label">正在读取成就统计</span>
          <span className="site-achievement-placeholder" aria-hidden="true" />
        </>}
      </div>
    </section>
  );
}
