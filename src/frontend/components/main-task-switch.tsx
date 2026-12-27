import { ListChecks, LockKeyhole, Swords, UsersRound } from 'lucide-react';
import { useId, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import type { MainTask } from '../../shared/user-options';
import { mainTaskLabels } from '@/lib/main-task';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const choices = [
  { value: 'daily', Icon: ListChecks },
  { value: 'arena_weekly', Icon: Swords },
  { value: 'team_raid', Icon: UsersRound },
] as const;

export function MainTaskSwitch({ value, disabled, locked = false, onChange, children }: {
  value: MainTask;
  disabled: boolean;
  locked?: boolean;
  onChange: (value: MainTask) => void;
  children?: ReactNode;
}) {
  const panelId = useId();
  const workbench = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const list = tabList.current;
    const selected = list?.querySelector<HTMLElement>('[data-state="active"]');
    if (!list || !selected) return;
    const updateInk = () => {
      // 窗口变窄时，旧下划线也要随标签栏缩放，避免动画移到“任务进行中”下方。
      const width = list.clientWidth;
      if (!width) return;
      const right = Math.max(0, width - selected.offsetLeft - selected.offsetWidth);
      list.style.setProperty('--ink-left', `${selected.offsetLeft / width * 100}%`);
      list.style.setProperty('--ink-right', `${right / width * 100}%`);
    };
    updateInk();
    const resize = new ResizeObserver(updateInk);
    resize.observe(list);
    resize.observe(selected);
    return () => resize.disconnect();
  }, [value]);

  function move(event: PointerEvent<HTMLDivElement>) {
    const panel = workbench.current;
    if (!panel || event.pointerType !== 'mouse' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    panel.style.setProperty('--rx', `${(0.5 - y) * 6}deg`);
    panel.style.setProperty('--ry', `${(x - 0.5) * 7}deg`);
    panel.style.setProperty('--gx', `${x * 100}%`);
    panel.style.setProperty('--gy', `${y * 100}%`);
  }

  function reset() {
    workbench.current?.style.removeProperty('--rx');
    workbench.current?.style.removeProperty('--ry');
  }

  return <div className="workbench-wrap" onPointerMove={move} onPointerLeave={reset}>
    <Tabs ref={workbench} value={value} onValueChange={task => onChange(task as MainTask)}
      activationMode="manual" className="main-task-tabs workbench">
    <div className="main-task-navigation">
      <TabsList ref={tabList} variant="line" aria-label="主任务" className="main-task-list">
        {choices.map(({ value: task, Icon }) => <TabsTrigger key={task} value={task}
          disabled={disabled || locked} aria-controls={panelId} className="main-task-trigger">
          <Icon aria-hidden="true" className="size-4" />
          {mainTaskLabels[task]}
        </TabsTrigger>)}
        <span className="workbench-tab-ink" aria-hidden="true" />
      </TabsList>
      {locked && <span className="main-task-locked"><LockKeyhole aria-hidden="true" />任务进行中</span>}
    </div>
    <TabsContent key={value} id={panelId} value={value} className="main-task-content">{children}</TabsContent>
    </Tabs>
  </div>;
}
