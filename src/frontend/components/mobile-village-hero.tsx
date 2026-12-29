import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Origami } from 'lucide-react';
import { registrationGroup } from './registration-notice';
import { KonanPaperTrick, PaperButterfly } from './konan-paper-trick';
import './village-scene.css';

export function MobileVillageHero() {
  const [notice, setNotice] = useState('');
  const timer = useRef<number>(undefined);
  const number = useRef<HTMLElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copyGroup() {
    try {
      await navigator.clipboard.writeText(registrationGroup);
      setNotice('已复制');
    } catch {
      if (number.current) window.getSelection()?.selectAllChildren(number.current);
      setNotice('请手动复制');
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNotice(''), 2200);
  }

  return <section className="konan-scene" aria-label="小南立绘">
    <div className="konan-bubble" role="note" aria-label="注册须知">
      <span className="bubble-heading">
        <Origami aria-hidden="true" />小南 · 注册须知
        <span className="copy-confirmation" role="status">{notice}</span>
      </span>
      <span className="bubble-message">
        <span className="sr-only">注册后请加入下方 QQ 群，进群后联系群主审核。</span>
        陌生加群申请一律不予通过
      </span>
      <button type="button" className="bubble-group" onClick={copyGroup} aria-label={`复制 QQ 群号 ${registrationGroup}`}>
        QQ 群 <strong ref={number}>{registrationGroup}</strong>
        {notice === '已复制' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </button>
    </div>
    <div className="konan-figure">
      <img className="konan-img" src="/images/konan-cel.webp" alt="" width="1024" height="1536" draggable={false} />
      <span className="konan-butterfly" aria-hidden="true">
        <svg viewBox="-56 -64 112 102" focusable="false"><PaperButterfly /></svg>
      </span>
      <KonanPaperTrick />
    </div>
  </section>;
}
