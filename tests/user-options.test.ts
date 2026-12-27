import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_USER_OPTIONS, getMainTask, isLegacyRaid, mainTasks, parseUserOptions, withMainTask } from '../src/shared/user-options.js';
import { isRunTask, parseRunEvents } from '../src/frontend/lib/task-run.js';

const at = '2026-10-13T00:00:00.000Z';
const task = { id: 'task', status: 'queued', createdAt: at, expiresAt: at };

test('用户设置默认全部刷取秘境，旧布尔值归一化为模式且不修改输入或默认值', () => {
  assert.deepEqual(DEFAULT_USER_OPTIONS, { equipmentStamina: true, secretRealmMode: 'all' });
  for (const [value, expected] of [
    [undefined, { equipmentStamina: true, secretRealmMode: 'all' }],
    [{}, { equipmentStamina: true, secretRealmMode: 'all' }],
    [{ equipmentStamina: false }, { equipmentStamina: false, secretRealmMode: 'all' }],
    [{ secretRealmOnce: true }, { equipmentStamina: true, secretRealmMode: 'once' }],
    [{ secretRealmOnce: false }, { equipmentStamina: true, secretRealmMode: 'all' }],
    [{ secretRealmMode: 'skip' }, { equipmentStamina: true, secretRealmMode: 'skip' }],
    [{ secretRealmMode: 'once', secretRealmOnce: true }, { equipmentStamina: true, secretRealmMode: 'once' }],
    [{ secretRealmMode: 'all', secretRealmOnce: false }, { equipmentStamina: true, secretRealmMode: 'all' }],
  ] as const) {
    const before = JSON.stringify(value);
    const parsed = parseUserOptions(value);
    assert.deepEqual(parsed, expected);
    assert.equal(JSON.stringify(value), before);
    assert.notEqual(parsed, value);
    assert.notEqual(parsed, DEFAULT_USER_OPTIONS);
  }
});

test('前后端共用解析保留体力开关和三种秘境模式，执行记录保留统一 JSON', () => {
  for (const equipmentStamina of [true, false]) for (const secretRealmMode of ['once', 'all', 'skip'] as const) {
    const userOptions = { equipmentStamina, secretRealmMode };
    assert.deepEqual(parseUserOptions(userOptions), userOptions);
    const selectedTask = { ...task, userOptions };
    assert.ok(isRunTask(selectedTask));
    const parsed = parseRunEvents({ task: selectedTask, run: null, logs: [], nextCursor: '0-0',
      hasMore: false, truncated: false }, task.id, '0-0');
    assert.deepEqual(parsed.task.userOptions, userOptions);
    assert.equal(Object.hasOwn(parsed.task.userOptions!, 'secretRealmOnce'), false);
  }
  assert.ok(isRunTask({ ...task, userOptions: { equipmentStamina: false } }));
  assert.ok(isRunTask(task));
});

test('主任务显式选择原样保留，旧请求和记录缺省继续刷日常', () => {
  assert.equal(getMainTask(), 'daily');
  assert.equal(getMainTask(null), 'daily');
  assert.equal(getMainTask(parseUserOptions({})), 'daily');
  assert.equal(Object.hasOwn(parseUserOptions({})!, 'mainTask'), false);
  for (const mainTask of mainTasks) {
    const value = { mainTask, equipmentStamina: false, secretRealmOnce: true };
    const before = JSON.stringify(value);
    const userOptions = { mainTask, equipmentStamina: false, secretRealmMode: 'once' as const,
      ...(mainTask === 'team_raid' ? { teamRaidMode: 'ten_tails' as const } : {}) };
    assert.deepEqual(parseUserOptions(value), userOptions);
    assert.equal(getMainTask(userOptions), mainTask);
    assert.equal(JSON.stringify(value), before);
    const selectedTask = { ...task, userOptions };
    assert.ok(isRunTask(selectedTask));
    assert.deepEqual(parseRunEvents({ task: selectedTask, run: null, logs: [], nextCursor: '0-0',
      hasMore: false, truncated: false }, task.id, '0-0').task.userOptions, userOptions);
  }
});

test('旧团本默认十尾人柱力，切换任务清除团本选择并保留日常偏好', () => {
  const prefs = { equipmentStamina: false, secretRealmMode: 'skip' as const };
  const raid = withMainTask(prefs, 'team_raid');
  assert.deepEqual(raid, { ...prefs, mainTask: 'team_raid', teamRaidMode: 'ten_tails' });
  assert.deepEqual(parseUserOptions({ mainTask: 'team_raid' }), { ...DEFAULT_USER_OPTIONS, mainTask: 'team_raid', teamRaidMode: 'ten_tails' });
  for (const mainTask of ['daily', 'arena_weekly'] as const) {
    assert.deepEqual(withMainTask(raid, mainTask), { ...prefs, mainTask });
    assert.equal(parseUserOptions({ ...raid, mainTask }), null);
  }
  assert.equal(parseUserOptions({ teamRaidMode: 'ten_tails' }), null);
  for (const teamRaidMode of [null, '', 'other', 'pain', 'skip', true, 1, [], {}]) {
    assert.equal(parseUserOptions({ ...raid, teamRaidMode }), null);
  }
});

test('团本只接受选关，不接收改难度和扣券的参数', () => {
  for (const teamRaidMode of ['shinobi_war', 'tailed_beasts', 'ten_tails', 'limbo'] as const) {
    const options = { ...DEFAULT_USER_OPTIONS, mainTask: 'team_raid' as const, teamRaidMode };
    assert.deepEqual(parseUserOptions(options), options);
    assert.equal(isRunTask({ ...task, userOptions: options }), true);
    const shura = teamRaidMode === 'shinobi_war' || teamRaidMode === 'tailed_beasts';
    assert.equal(isLegacyRaid(options), shura);
    const fresh = withMainTask(options, 'team_raid');
    assert.deepEqual(fresh, shura ? { ...options, teamRaidRulesVersion: 2 } : options);
    assert.deepEqual(parseUserOptions(fresh), fresh);
    assert.equal(isLegacyRaid(fresh), false);
    assert.deepEqual(withMainTask(fresh, 'arena_weekly'), { ...DEFAULT_USER_OPTIONS, mainTask: 'arena_weekly' });
    for (const teamRaidRulesVersion of [null, true, '2', 0, 1, 3, ...(shura ? [] : [2])]) {
      assert.equal(parseUserOptions({ ...options, teamRaidRulesVersion }), null);
    }
    assert.deepEqual(withMainTask(options, 'daily'), { ...DEFAULT_USER_OPTIONS, mainTask: 'daily' });
    assert.equal(parseUserOptions({ ...options, teamRaidDifficulty: 'normal' }), null);
    assert.equal(parseUserOptions({ ...options, practice: false }), null);
    assert.equal(parseUserOptions({ ...options, paid: true }), null);
  }
});

test('非法秘境值和未知字段在共用解析与前端执行记录校验中被拒绝', () => {
  for (const userOptions of [null, [], 'true', true, { secretRealmOnce: 'false' }, { secretRealmOnce: 0 },
    { secretRealmOnce: null }, { secretRealmOnce: [] }, { secretRealmOnce: {} },
    { equipmentStamina: 'true', secretRealmOnce: false }, { secretRealmOnce: true, other: false },
    { secretRealmOnce: undefined }, { secretRealmMode: 'invalid' }, { secretRealmMode: '' },
    { secretRealmMode: true }, { secretRealmMode: 0 }, { secretRealmMode: null },
    { secretRealmMode: [] }, { secretRealmMode: {} }, { secretRealmMode: undefined },
    { secretRealmMode: 'skip', secretRealmOnce: true }, { secretRealmMode: 'skip', secretRealmOnce: false },
    { secretRealmMode: 'once', secretRealmOnce: false }, { secretRealmMode: 'all', secretRealmOnce: true },
    { secretRealmMode: 'once', secretRealmOnce: 'true' },
    ...[undefined, null, '', 'arena', 'DAILY', false, 0, [], {}].map(mainTask => ({ mainTask }))]) {
    assert.equal(parseUserOptions(userOptions), null, JSON.stringify(userOptions));
    assert.equal(isRunTask({ ...task, userOptions }), false, JSON.stringify(userOptions));
    assert.throws(() => parseRunEvents({ task: { ...task, userOptions }, run: null, logs: [],
      nextCursor: '0-0', hasMore: false, truncated: false }, task.id, '0-0'));
  }
});
