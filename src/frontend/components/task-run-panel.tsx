import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { isRunTerminal, type TaskRunView } from '@/lib/task-run';
import { useBottomLogLoader } from '@/hooks/use-bottom-log-loader';
import './task-run-panel.css';

const levelLabels = { INFO: '信息', WARNING: '注意', ERROR: '错误' };
const timeLabel = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });

function emptyLogMessage(view: TaskRunView | null) {
  if (!view) return '登录后可查看实时终端日志。';
  if (view.loading) return '正在读取执行记录…';
  if (!view.task) return '当前没有实时日志。';
  if (view.run?.logSource === 'disabled') return '本次任务未启用执行日志记录。';
  if (view.unavailable || view.run && isRunTerminal(view.run.status)) return '本次任务未留下详细执行日志。';
  return '任务开始后，执行日志会显示在这里。';
}

export function TaskRunPanel({ view, retry }: { view: TaskRunView | null; retry: () => void }) {
  const taskId = view?.task?.id ?? '';
  const error = view?.error;
  const canRead = Boolean(view?.task && !view.polling && !view.loading && view.run?.logSource !== 'disabled' && !error);
  const scrollHandlers = useBottomLogLoader(canRead, retry, taskId);
  const scrollArea = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => { following.current = true; }, [taskId]);
  const lastLog = view?.logs.at(-1)?.id;
  useEffect(() => {
    if (following.current && scrollArea.current) scrollArea.current.scrollTop = scrollArea.current.scrollHeight;
  }, [lastLog, taskId]);

  return (
    <div {...scrollHandlers} ref={scrollArea} role="log" aria-label="任务执行日志" aria-live="off" tabIndex={0}
      onScroll={event => {
        scrollHandlers.onScroll(event);
        const area = event.currentTarget;
        following.current = area.scrollHeight - area.scrollTop - area.clientHeight < 48;
      }}
      className="task-run-panel task-run-panel-optimized max-h-80 overflow-y-auto rounded-lg border p-4 text-xs leading-7 sm:p-6">
      {view?.logs.map(log => <div key={log.id} className="mb-1.5 flex items-start gap-2 font-mono">
        <time dateTime={log.time} className="shrink-0 tabular-nums text-muted-foreground/70">{timeLabel(log.time)}</time>
        <span className={`shrink-0 ${log.level === 'ERROR' ? 'text-rose-500' : log.level === 'WARNING' ? 'text-amber-600' : 'text-muted-foreground'}`}>{levelLabels[log.level]}</span>
        <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{log.message}</span>
      </div>)}
      {error ? (
        <p className="flex flex-wrap items-center justify-between gap-2 text-destructive">
          <span role="alert">{error}</span><Button type="button" variant="outline" size="sm" onClick={retry}>重试更新</Button>
        </p>
      ) : !lastLog && <p className="text-center text-sm leading-6 text-muted-foreground">{emptyLogMessage(view)}</p>}
      {canRead && <p className="mt-3 text-xs text-muted-foreground">继续向下滚动可刷新日志</p>}
    </div>
  );
}
