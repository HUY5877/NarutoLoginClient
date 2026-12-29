import { ListChecks, LockKeyhole, Swords, UsersRound } from 'lucide-react';
import { useId, type PointerEvent, type ReactNode } from 'react';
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
  const active = choices.findIndex(task => task.value === value);

  function move(event: PointerEvent<HTMLDivElement>) {
    const panel = event.currentTarget;
    if (event.pointerType !== 'mouse' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    panel.style.setProperty('--gx', `${x * 100}%`);
    panel.style.setProperty('--gy', `${y * 100}%`);
  }

  return <div className="workbench-wrap" onPointerMove={move}>
    <Tabs value={value} onValueChange={task => onChange(task as MainTask)}
      activationMode="manual" className="main-task-tabs workbench">
      <div className="main-task-navigation">
        <TabsList variant="line" aria-label="主任务" className="main-task-list">
          {choices.map(({ value: task, Icon }) => <TabsTrigger key={task} value={task}
            disabled={disabled || locked} aria-controls={panelId} className="main-task-trigger">
            <Icon aria-hidden="true" className="size-4" />
            {mainTaskLabels[task]}
          </TabsTrigger>)}
          <span className="workbench-tab-ink" style={{ transform: `translateX(${active * 100}%)` }} aria-hidden="true" />
        </TabsList>
        {locked && <span className="main-task-locked"><LockKeyhole aria-hidden="true" />任务进行中</span>}
      </div>
      <TabsContent key={value} id={panelId} value={value} className="main-task-content">{children}</TabsContent>
    </Tabs>
  </div>;
}
