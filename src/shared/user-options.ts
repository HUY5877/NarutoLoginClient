export const secretRealmModes = ['once', 'all', 'skip'] as const;
export type SecretRealmMode = typeof secretRealmModes[number];
export const mainTasks = ['daily', 'arena_weekly', 'team_raid'] as const;
export type MainTask = typeof mainTasks[number];
export const teamRaidModes = ['shinobi_war', 'tailed_beasts', 'ten_tails', 'limbo'] as const;
export type TeamRaidMode = typeof teamRaidModes[number];
export const defaultRaidMode: TeamRaidMode = 'ten_tails';
export const teamRaids = {
  shinobi_war: { name: '忍界大战', level: 130, players: 12 },
  tailed_beasts: { name: '尾兽战场', level: 140, players: 12 },
  ten_tails: { name: '十尾人柱力', level: 150, players: 6 },
  limbo: { name: '轮墓边狱', level: 160, players: 6 },
} as const;

/** All user-selected task options travel together in this JSON object. */
export interface UserOptions {
  mainTask?: MainTask;
  teamRaidMode?: TeamRaidMode;
  teamRaidRulesVersion?: 2;
  equipmentStamina: boolean;
  secretRealmMode: SecretRealmMode;
}

export const DEFAULT_USER_OPTIONS: Readonly<UserOptions> = Object.freeze({ equipmentStamina: true, secretRealmMode: 'all' });

export function getMainTask(options?: Pick<UserOptions, 'mainTask'> | null): MainTask {
  return options?.mainTask ?? 'daily';
}

export function isMainTask(value: unknown): value is MainTask {
  return typeof value === 'string' && mainTasks.includes(value as MainTask);
}

/** A raid choice belongs only to its own task. Preserve daily preferences when switching tabs. */
export function withMainTask(options: UserOptions, mainTask: MainTask): UserOptions {
  const { equipmentStamina, secretRealmMode } = options;
  const base = { equipmentStamina, secretRealmMode, mainTask };
  if (mainTask !== 'team_raid') return base;
  const teamRaidMode = options.teamRaidMode ?? defaultRaidMode;
  return { ...base, teamRaidMode, ...(teamRaids[teamRaidMode].players === 12 ? { teamRaidRulesVersion: 2 } : {}) };
}

/** 历史记录按旧规则读取。旧页面承诺不扣券的申请不能被自动升级。 */
export function isLegacyRaid(options: UserOptions) {
  return options.mainTask === 'team_raid' && teamRaids[options.teamRaidMode ?? defaultRaidMode].players === 12
    && options.teamRaidRulesVersion === undefined;
}

/** Missing options on older requests keep the original daily-task behavior. */
export function parseUserOptions(value: unknown): UserOptions | null {
  if (value === undefined) return { ...DEFAULT_USER_OPTIONS };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some(key => !['mainTask', 'teamRaidMode', 'teamRaidRulesVersion',
    'equipmentStamina', 'secretRealmMode', 'secretRealmOnce'].includes(key))) return null;
  const selected = value as Record<string, unknown>;
  const hasMainTask = Object.hasOwn(selected, 'mainTask');
  if (hasMainTask && !isMainTask(selected.mainTask)) return null;
  const hasRaid = Object.hasOwn(selected, 'teamRaidMode');
  if (hasRaid && (!hasMainTask || selected.mainTask !== 'team_raid'
    || !teamRaidModes.includes(selected.teamRaidMode as TeamRaidMode))) return null;
  const hasRules = Object.hasOwn(selected, 'teamRaidRulesVersion');
  if (hasRules && (!hasRaid || teamRaids[selected.teamRaidMode as TeamRaidMode].players !== 12
    || selected.teamRaidRulesVersion !== 2)) return null;
  const equipmentStamina = selected.equipmentStamina === undefined
    ? DEFAULT_USER_OPTIONS.equipmentStamina : selected.equipmentStamina;
  if (typeof equipmentStamina !== 'boolean') return null;
  const hasMode = Object.hasOwn(selected, 'secretRealmMode');
  const hasLegacy = Object.hasOwn(selected, 'secretRealmOnce');
  if (hasLegacy && typeof selected.secretRealmOnce !== 'boolean') return null;
  const legacyMode = selected.secretRealmOnce === true ? 'once' : 'all';
  const mode = hasMode ? selected.secretRealmMode : hasLegacy ? legacyMode : DEFAULT_USER_OPTIONS.secretRealmMode;
  if (typeof mode !== 'string' || !secretRealmModes.includes(mode as SecretRealmMode)) return null;
  if (hasMode && hasLegacy && mode !== legacyMode) return null;
  const options = { equipmentStamina, secretRealmMode: mode as SecretRealmMode };
  if (!hasMainTask) return options;
  if (hasRaid) return { ...options, mainTask: 'team_raid', teamRaidMode: selected.teamRaidMode as TeamRaidMode,
    ...(hasRules ? { teamRaidRulesVersion: 2 } : {}) };
  return withMainTask(options, selected.mainTask as MainTask);
}
