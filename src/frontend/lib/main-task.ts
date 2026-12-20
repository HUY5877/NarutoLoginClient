import { taskFailureMessage } from '../../shared/task-errors';
import type { TaskRun } from './task-run';
import type { MainTask } from '../../shared/user-options';

export const mainTaskLabels: Record<MainTask, string> = {
  daily: '日常任务',
  arena_weekly: '决斗场周胜',
  team_raid: '团队副本',
};

export function mainTaskTitle(task: MainTask) {
  return task === 'team_raid' ? '团队副本 · 十尾人柱力' : mainTaskLabels[task];
}

const raidSteps = ['准备挑战', '组队匹配', '第一阶段', '第二阶段', '第三阶段', '通关结算'];

export function teamRaidStep(task: MainTask, run: TaskRun | null) {
  if (task !== 'team_raid' || run?.status !== 'running_daily'
    || run.actionTotal !== raidSteps.length - 1 || run.actionIndex === undefined) return;
  return raidSteps[run.actionIndex];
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
