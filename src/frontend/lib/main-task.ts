import { taskFailureMessage } from '../../shared/task-errors';
import type { MainTask } from '../../shared/user-options';

export const mainTaskLabels: Record<MainTask, string> = {
  daily: '日常任务',
  arena_weekly: '决斗场周胜',
  team_raid: '团队副本',
};

export function mainTaskTitle(task: MainTask) {
  return task === 'team_raid' ? '团队副本 · 十尾人柱力' : mainTaskLabels[task];
}

/** Older workers use daily error codes for the shared execution lifecycle. */
export function mainTaskFailureMessage(mainTask: MainTask, code: unknown, fallback?: string): string {
  if (mainTask !== 'daily') {
    const name = mainTask === 'team_raid' ? '团队副本' : '决斗场周胜任务';
    if (code === 'daily_timeout') return `${name}执行超时，请查看执行日志。`;
    if (code === 'daily_failed') return `${name}执行失败，请查看执行日志。`;
  }
  return taskFailureMessage(code, fallback);
}
