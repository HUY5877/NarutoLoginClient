import { useEffect, useState } from 'react';
import { isRunTask, type RunTask, type TaskRun } from '@/lib/task-run';
import { loginTypeLabels } from '../../shared/login-types';
import { getMainTask } from '../../shared/user-options';
import { isSkippedTeamRaid, mainTaskFailureMessage, mainTaskTitle, teamRaidStep } from '@/lib/main-task';

interface RecordItem { task: RunTask; run: TaskRun | null }

const statusLabels = {
  done: '已完成', running: '进行中', failed: '未完成', cancelled: '已取消', queued: '排队中', unknown: '无状态记录',
};

function formatStart(value: string) {
  const start = new Date(value);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const day = start.toDateString() === today.toDateString() ? '今天'
    : start.toDateString() === yesterday.toDateString() ? '昨天'
      : `${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
  return `${day} ${start.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}

function duration(run: TaskRun | null) {
  if (!run?.startedAt || !run.finishedAt) return '';
  const seconds = Math.floor((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const minutes = Math.floor(seconds / 60);
  return `耗时 ${minutes ? `${minutes} 分 ` : ''}${seconds % 60} 秒`;
}

function RecordFace({ task, run }: RecordItem) {
  const mainTask = getMainTask(task.userOptions);
  const name = mainTaskTitle(mainTask, task.userOptions);
  const failed = run ? ['failed', 'interrupted', 'expired'].includes(run.status) : task.status === 'failed';
  const status = run?.errorCode === 'user_cancelled' ? 'cancelled' : run?.status === 'completed' ? 'done' : failed ? 'failed'
    : run?.status === 'queued' || !run && task.status === 'queued' ? 'queued'
      : run || ['starting_emulator', 'opening_game', 'preparing_qr', 'qr_ready'].includes(task.status) ? 'running' : 'unknown';
  const actionProgress = run?.actionIndex !== undefined && run.actionTotal && run.actionTotal > 0
    ? Math.round(run.actionIndex / run.actionTotal * 100) : null;
  const stageProgress = run?.startedAt || run?.authorizedAt || run?.scanCapturedAt ? 66 : status !== 'unknown' ? 33 : 0;
  const statusText = isSkippedTeamRaid(mainTask, run) ? '已跳过' : statusLabels[status];
  const progress = status === 'done' ? 100 : Math.min(99, actionProgress ?? stageProgress);
  const channel = task.loginType ? loginTypeLabels[task.loginType] : null;
  const realm = mainTask === 'daily' && task.userOptions?.secretRealmMode;
  const detail = failed && run?.errorCode ? mainTaskFailureMessage(mainTask, run.errorCode)
    : mainTask === 'team_raid' ? (run?.raidAlreadyRunning ? '已有团本进行中' : teamRaidStep(mainTask, run))
    : run?.actionIndex !== undefined && run.actionTotal ? `动作 ${run.actionIndex} / ${run.actionTotal}`
      : realm === 'once' ? '秘境一次' : realm === 'all' ? '消耗全部扫荡券' : realm === 'skip' ? '跳过秘境' : null;
  const elapsed = duration(run);
  return <>
    <span className="task-record-top">
      <strong>{name}</strong>
      <span className="task-record-status" data-status={status}>{statusText}</span>
    </span>
    <span className="task-record-id">
      <time dateTime={task.createdAt}>{formatStart(task.createdAt)}</time><span aria-hidden="true">·</span><span title={task.id}>{task.id}</span>
    </span>
    <span className="task-record-bar" role="progressbar" aria-label={`${name}执行进度`} aria-valuenow={status === 'unknown' ? undefined : progress}
      aria-valuetext={status === 'done' || actionProgress === null ? statusText : undefined}>
      <i style={{ width: `${progress}%` }} />
    </span>
    <span className="task-record-meta">
      {channel && <span>{channel}</span>}{detail && <span>{detail}</span>}{elapsed && <span>{elapsed}</span>}
      {status === 'unknown' && <span>暂无执行状态</span>}
    </span>
  </>;
}

export function TaskRecordList({ userId, current, onUnauthorized, onCurrentTask }: {
  userId: string | null;
  current: RecordItem | null;
  onUnauthorized: () => void;
  onCurrentTask: () => void;
}) {
  const [items, setItems] = useState<RecordItem[] | null>(null);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      setError(true);
      controller.abort();
    }, 10_000);
    setError(false);
    queueMicrotask(async () => {
      if (controller.signal.aborted) return;
      try {
        const response = await fetch('/api/task-runs/history', { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.status === 401) { onUnauthorized(); return; }
        if (!response.ok) throw new Error('Task history request failed');
        const body = await response.json() as { items: RecordItem[] };
        if (!Array.isArray(body?.items) || !body.items.every(item => item && isRunTask(item.task))) {
          throw new Error('Invalid task history');
        }
        if (!controller.signal.aborted) setItems(body.items);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        window.clearTimeout(timeout);
      }
    });
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [userId, onUnauthorized, refresh]);

  const currentRecord = current && { ...current, run: current.run ?? items?.find(item => item.task.id === current.task.id)?.run ?? null };
  const records = (items ?? []).filter(item => item.task.id !== currentRecord?.task.id);
  return <div className="task-record-list">
    {currentRecord && (
      <button type="button" className="task-record-card" data-task-id={currentRecord.task.id} onClick={onCurrentTask}>
        <RecordFace {...currentRecord} />
      </button>
    )}
    {records.map(item => <article key={item.task.id} className="task-record-card" data-task-id={item.task.id}><RecordFace {...item} /></article>)}
    {error ? (
      <p className="task-record-empty" role="status">暂时读不到任务记录。 <button type="button" onClick={() => setRefresh(value => value + 1)}>重试</button></p>
    ) : userId && items === null ? (
      <p className="task-record-empty" role="status">正在读取任务记录…</p>
    ) : !currentRecord && records.length === 0 && <p className="task-record-empty">{userId ? '当前暂无任务记录' : '登录后可查看你的任务记录。'}</p>}
  </div>;
}
