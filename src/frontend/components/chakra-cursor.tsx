import { useEffect, useRef } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  hue: number;
  spin: number;
  vspin: number;
  shuriken: boolean;
}

const PALETTE = [45, 36, 24, 52]; // 金黄查克拉色相范围

/**
 *鼠标查克拉拖尾：金色光尘 + 偶尔旋转的小手里剑，使用加色混合叠在页面上。
 * 仅在精细指针（鼠标）且未开启减少动态偏好时启用。
 */
export function ChakraCursor() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const finePointer = useMediaQuery("(min-width: 800px) and (pointer: fine)");
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");

  useEffect(() => {
    if (!finePointer || reduced) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let particles: Particle[] = [];
    let last: { x: number; y: number } | null = null;

    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const onMove = (e: PointerEvent) => {
      if (document.hidden || e.pointerType === "touch") return;
      const mx = e.clientX, my = e.clientY;
      const dx = last ? mx - last.x : 0, dy = last ? my - last.y : 0;
      // 根据移动速度喷出粒子，速度越快拖尾越长
      const dist = Math.min(80, Math.hypot(dx, dy));
      last = { x: mx, y: my };
      const count = Math.min(3, 1 + Math.floor(dist / 24));
      for (let i = 0; i < count; i++) {
        if (particles.length >= 64) particles.shift();
        const angle = Math.random() * Math.PI * 2;
        const speed = 0.4 + Math.random() * (0.6 + dist * 0.03);
        particles.push({
          x: mx + (Math.random() - 0.5) * 6,
          y: my + (Math.random() - 0.5) * 6,
          vx: Math.cos(angle) * speed + Math.max(-6, Math.min(6, dx * 0.12)),
          vy: Math.sin(angle) * speed + Math.max(-6, Math.min(6, dy * 0.12)) - 0.25,
          life: 0,
          maxLife: 18 + Math.random() * 18,
          size: 1 + Math.random() * 1.6,
          hue: PALETTE[(Math.random() * PALETTE.length) | 0],
          spin: Math.random() * Math.PI * 2,
          vspin: (Math.random() - 0.5) * 0.3,
          shuriken: Math.random() < 0.06,
        });
      }
      if (!raf) raf = requestAnimationFrame(frame);
    };
    window.addEventListener("pointermove", onMove, { passive: true });

    const drawShuriken = (p: Particle, alpha: number) => {
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.spin);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = `hsla(${p.hue}, 90%, 72%, 1)`;
      const s = p.size * 3.2;
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const a = (Math.PI / 2) * i;
        ctx.lineTo(Math.cos(a) * s, Math.sin(a) * s);
        ctx.lineTo(Math.cos(a + Math.PI / 4) * s * 0.32, Math.sin(a + Math.PI / 4) * s * 0.32);
      }
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.arc(0, 0, s * 0.16, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${p.hue}, 60%, 30%, ${alpha})`;
      ctx.fill();
      ctx.restore();
    };

    const frame = () => {
      raf = 0;
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      ctx.globalCompositeOperation = "lighter";
      particles = particles.filter((p) => p.life < p.maxLife);
      for (const p of particles) {
        p.life++;
        p.x += p.vx;
        p.y += p.vy;
        p.vy -= 0.012; // 轻微上浮，像查克拉
        p.vx *= 0.985;
        p.vy *= 0.985;
        p.spin += p.vspin;
        const t = p.life / p.maxLife;
        const alpha = (1 - t) * 0.85;
        if (p.shuriken) {
          drawShuriken(p, alpha);
        } else {
          const r = p.size * (1 + t * 1.6);
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
          g.addColorStop(0, `hsla(${p.hue}, 100%, 78%, ${alpha})`);
          g.addColorStop(0.5, `hsla(${p.hue}, 95%, 60%, ${alpha * 0.5})`);
          g.addColorStop(1, `hsla(${p.hue}, 95%, 55%, 0)`);
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalCompositeOperation = "source-over";
      if (particles.length) raf = requestAnimationFrame(frame);
    };

    const onVisibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(raf);
        raf = 0;
        particles = [];
        last = null;
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [finePointer, reduced]);

  if (!finePointer || reduced) return null;
  return <canvas ref={canvasRef} className="chakra-canvas" aria-hidden="true" />;
}
