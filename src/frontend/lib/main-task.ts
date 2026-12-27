import { taskFailureMessage } from '../../shared/task-errors';
import type { RunLog, TaskRun } from './task-run';
import { defaultRaidMode, isLegacyRaid, teamRaids, type MainTask, type UserOptions } from '../../shared/user-options';

export const mainTaskLabels: Record<MainTask, string> = {
  daily: '日常任务',
  arena_weekly: '决斗场周胜',
  team_raid: '团队副本',
};

export function raidTitle(options?: UserOptions) {
  const raid = teamRaids[options?.teamRaidMode ?? defaultRaidMode];
  if (options && isLegacyRaid(options)) return `${raid.name} · 修罗练习`;
  return raid.players === 12 ? `${raid.name} · 修罗` : raid.name;
}

export function mainTaskTitle(task: MainTask, options?: UserOptions) {
  return task === 'team_raid' ? `团队副本 · ${raidTitle(options)}` : mainTaskLabels[task];
}

const raidSteps = ['准备挑战', '组队匹配', '第一阶段', '第二阶段', '第三阶段', '第四阶段'];
const raidRetry = new RegExp(`^(?:${Object.values(teamRaids).map(raid => raid.name).join('|')})((?:组队|战斗)?第 \\d+/\\d+ 次重试)`);

export function teamRaidStep(task: MainTask, run: TaskRun | null, logs: RunLog[] = []) {
  if (task !== 'team_raid' || run?.status !== 'running_daily'
    || (run.actionTotal !== 5 && run.actionTotal !== 6)
    || run.actionIndex === undefined || run.actionIndex > run.actionTotal) return;
  const stage = run.actionIndex === run.actionTotal ? '通关结算' : raidSteps[run.actionIndex];
  if (!stage) return;
  // 只统计执行端明确报告的重试。匹配期间退出广告房或等待超时换房不单独计次。
  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i];
    if (log.actionIndex !== 0 || log.actionTotal !== run.actionTotal) continue;
    const retry = raidRetry.exec(log.message);
    if (retry) return `${retry[1]} · ${stage}`;
  }
  return stage;
}

export function isSkippedTeamRaid(task: MainTask, run: TaskRun | null) {
  // 仅正常结束且仍在准备阶段时表示跳过。续领奖励也会进入结算阶段。
  return task === 'team_raid' && run?.status === 'completed'
    && (run.raidAlreadyRunning === true || ((run.actionTotal === 5 || run.actionTotal === 6) && run.actionIndex === 0));
}

const existingRaidHint = '您有正在进行的团本，脚本无法自动完成本次任务。请等待团本结束后再申请。';

export function teamRaidSkipHint(logs: RunLog[], options?: UserOptions, run?: TaskRun) {
  if (run?.raidAlreadyRunning) return existingRaidHint;
  const { name, level } = teamRaids[options?.teamRaidMode ?? defaultRaidMode];
  for (let i = logs.length - 1; i >= 0; i--) {
    const { actionIndex, message } = logs[i];
    if (actionIndex !== undefined && actionIndex !== 0) continue;
    if (message.includes('有正在进行的团本')) return existingRaidHint;
    if (message.includes('未能确认所选副本仅消耗 1 张挑战券')) return '未能确认本次副本和用券数量，已取消，未消耗挑战券。';
    if (message.startsWith(`${name}未达到开放等级，跳过本次团本`)) {
      return `「${name}」需要 ${level} 级。游戏提示角色等级不足，本次未消耗挑战券。`;
    }
    const blocked = ['未在列表中显示', '未能选中', '未能开启挑战']
      .find(reason => message.startsWith(`${name}${reason}，跳过本次团本`));
    if (blocked) {
      const detail = blocked === '未在列表中显示' ? `列表中未显示「${name}」` : `「${name}」${blocked}`;
      return `${detail}。请确认角色已达 ${level} 级并解锁该副本。本次未消耗挑战券。`;
    }
    if (message.includes('检测到扣券提示，跳过本次练习')) return '练习遇到扣券提示，已取消，未消耗挑战券。';
    if (message.includes('未确认有剩余挑战券，跳过')) return '未能确认有剩余挑战券，本次未开团。';
    if (message.includes('今日已无奖励，取消并返回')) return '本次挑战没有奖励，已取消并返回主页。';
    if (message.includes('不允许本次扣券，取消并返回')) return '已取消本次扣券提示，未再次消耗挑战券。';
    if (message.includes('剩余时间不足，跳过')) return '剩余时间不足，本次未开团。';
  }
  return '本次未开团，可在执行日志中查看原因。';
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
