import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveTaskProgress, hasCapturedScan, hasGameAuthorization, selectProgressRun, type ProgressInput } from '../src/frontend/lib/task-progress';
import { emptyTaskRun, type RunStatus } from '../src/frontend/lib/task-run';
import type { Session } from '../src/frontend/hooks/use-login-session';
import { expireLoginSession } from '../src/frontend/lib/login-expiry';
import { deriveDailyCompletion } from '../src/frontend/lib/daily-completion';

const at = '2026-09-24T01:00:00.000Z';
const session: Session = { id: 'new-task', status: 'queued', createdAt: at, expiresAt: '2026-09-24T01:02:00.000Z', simulation: true };
function input(status?: RunStatus, patch: Partial<ProgressInput> = {}): ProgressInput {
  return { phase: 'queued', session, qrReady: false,
    view: { ...emptyTaskRun(), task: session, run: status ? {
      taskId: session.id, status, updatedAt: at,
      startedAt: ['running_daily', 'completed'].includes(status) ? at : null,
      finishedAt: ['completed', 'failed'].includes(status) ? at : null,
    } : null }, ...patch };
}
const states = (value: ProgressInput) => deriveTaskProgress(value).steps.map(step => step.state);

test('用户取消优先于授权、排队和旧进度，不显示为登录失败或任务成功', () => {
  for (const status of ['queued', 'waiting_scan', 'running_daily'] as const) {
    const local = input(status, { phase: 'failed', session: { ...session, status: 'failed', errorCode: 'user_cancelled' } });
    assert.equal(deriveTaskProgress(local).summary, '申请已取消');
    const remote = input('interrupted', { phase: 'login_confirmed' });
    Object.assign(remote.view.run!, { errorCode: 'user_cancelled', startedAt: at, secretRealmCompletedAt: at });
    assert.equal(deriveTaskProgress(remote).summary, '申请已取消');
  }
});

test('refresh pending overrides an older waiting_scan snapshot, while authorization wins without waiting for logs', () => {
  const refreshing = input('waiting_scan', { phase: 'preparing_qr', session: { ...session, refreshRequestId: 'pending' } });
  assert.deepEqual(states(refreshing), ['completed', 'active', 'pending']);
  assert.equal(deriveTaskProgress(refreshing).summary, '刷新二维码');
  const authorized = input('waiting_scan', { phase: 'login_confirmed', session: { ...session, loginAuthorized: true } });
  assert.deepEqual(states(authorized), ['completed', 'completed', 'active']);
  assert.equal(deriveTaskProgress(authorized).summary, '正在进入游戏');
});

test('抓号完成立即显示扫码成功，但不冒充游戏授权或脚本已经开始', () => {
  for (const source of ['run', 'session'] as const) {
    const current = input('waiting_scan', { phase: 'qr_ready', qrReady: true,
      session: { ...session, status: 'qr_ready', refreshRequestId: 'pending' } });
    if (source === 'run') Object.assign(current.view.run!, { scanCapturedAt: at });
    else Object.assign(current.session!, { scanCaptured: true });
    const progress = deriveTaskProgress(current);
    assert.equal(hasCapturedScan(current), true);
    assert.equal(hasGameAuthorization(current.view.run), false);
    assert.deepEqual(progress.steps.map(step => step.state), ['completed', 'completed', 'pending']);
    assert.equal(progress.summary, '扫码成功');
    assert.equal(progress.steps[1].description, '已收到扫码结果');
    assert.match(progress.steps[2].description, /正在登录游戏/);
    assert.doesNotMatch(progress.hint, /再次扫码/);
  }
});

test('抓号完成后登录失败或超时仍保留扫码成功证据，不显示二维码失败或脚本已执行', () => {
  for (const status of ['failed', 'expired', 'interrupted'] as const) {
    const current = input(status, { phase: status === 'interrupted' ? 'idle' : status,
      session: status === 'interrupted' ? null : { ...session, status } });
    Object.assign(current.view.run!, { scanCapturedAt: at, errorCode: 'login_failed' });
    const progress = deriveTaskProgress(current);
    assert.equal(progress.steps[1].state, 'completed');
    assert.equal(progress.steps[1].description, '已收到扫码结果');
    assert.equal(progress.steps[2].state, 'failed');
    assert.equal(progress.tone, 'danger');
    assert.match(progress.summary, /游戏登录/);
    assert.doesNotMatch(progress.summary, /二维码|脚本/);
  }
});

test('旧任务的抓号时间不能让新任务显示扫码成功', () => {
  const current = input('waiting_scan', { phase: 'qr_ready', qrReady: true });
  Object.assign(current.view.run!, { taskId: 'previous-task', scanCapturedAt: at });
  current.view.task = { ...session, id: 'previous-task' };
  assert.equal(deriveTaskProgress(current).summary, '等待扫码');
  assert.equal(hasCapturedScan(current), false);
  current.session = { ...current.session!, scanCaptured: true };
  for (const phase of ['restoring', 'submitting'] as const) assert.equal(hasCapturedScan({ ...current, phase }), false);
  assert.equal(hasCapturedScan({ ...current, awaitingSubmission: true }), false);
});

test('已扫码会话在任务流延迟时仍显示真实失败或到期，未扫码旧协议保持原状', () => {
  for (const status of ['failed', 'expired'] as const) {
    const current = input('waiting_scan', { phase: status, session: { ...session, status, scanCaptured: true } });
    const result = deriveTaskProgress(current);
    assert.equal(result.steps[1].state, 'completed');
    assert.equal(result.steps[2].state, 'failed');
    assert.equal(result.tone, 'danger');
  }
  assert.equal(hasCapturedScan(input('waiting_scan')), false);
  assert.equal(deriveTaskProgress(input('waiting_scan')).summary, '等待扫码');
});

test('unclaimed expiry reports capacity pressure only without execution evidence for this task', () => {
  const expired = expireLoginSession(session);
  const waiting = input(undefined, { phase: 'expired', session: expired });
  const result = deriveTaskProgress(waiting);
  assert.deepEqual(states(waiting), ['completed', 'failed', 'pending']);
  assert.equal(result.summary, '排队超时');
  assert.equal(result.steps[1].description, '服务器可用实例紧张，请稍后再试。');
  for (const status of ['starting_emulator', 'preparing_qr', 'waiting_scan', 'finishing_login', 'running_daily', 'failed'] as const) {
    const claimed = input(status, { phase: 'expired', session: expired });
    assert.doesNotMatch(JSON.stringify(deriveTaskProgress(claimed)), /实例紧张|排队超时/);
  }
  const oldRun = input('running_daily', { phase: 'expired', session: expired });
  oldRun.view.task = { ...session, id: 'old-task' }; oldRun.view.run!.taskId = 'old-task';
  assert.equal(deriveTaskProgress(oldRun).summary, '排队超时');
});

test('统一运行记录的queued状态仍显示等待领取', () => {
  assert.equal(deriveTaskProgress(input('queued')).steps[1].description, '等待空闲服务器');
});

test('统一运行记录的排队超时保留服务器容量提示', () => {
  const expired = input('expired', { phase: 'expired', session: expireLoginSession(session) });
  expired.view.run!.errorCode = 'queue_timeout';
  assert.equal(deriveTaskProgress(expired).summary, '排队超时');
});

test('right-side steps have three fixed titles and progress from submission through QR to script', () => {
  const fresh = input(undefined, { phase: 'idle', session: null, view: emptyTaskRun() });
  assert.deepEqual(deriveTaskProgress(fresh).steps.map(step => step.title), ['申请任务', '获取二维码', '执行任务']);
  assert.deepEqual(states(fresh), ['pending', 'pending', 'pending']);
  assert.deepEqual(states({ ...fresh, phase: 'restoring', awaitingSubmission: true }), ['active', 'pending', 'pending']);
  assert.deepEqual(states(input()), ['completed', 'active', 'pending']);
  assert.deepEqual(states(input('preparing_qr')), ['completed', 'active', 'pending']);
  assert.deepEqual(states(input('waiting_scan')), ['completed', 'completed', 'pending']);
  assert.deepEqual(states(input('running_daily')), ['completed', 'completed', 'active']);
  assert.deepEqual(states(input('completed')), ['completed', 'completed', 'completed']);
  for (const status of ['preparing_qr', 'waiting_scan', 'running_daily', 'completed'] as const) {
    assert.deepEqual(deriveTaskProgress(input(status)).steps.map(step => step.title), deriveTaskProgress(fresh).steps.map(step => step.title));
  }
});

test('clock validation failure belongs to QR stage and preserves its safe reason after expiry and refresh', () => {
  const value = input('failed');
  value.view.run!.errorCode = 'worker_clock_skew';
  for (const phase of ['queued', 'failed', 'expired', 'idle'] as const) {
    const current = { ...value, phase, session: phase === 'idle' ? null : { ...session, status: phase === 'expired' ? 'expired' as const : 'failed' as const } };
    const result = deriveTaskProgress(current);
    assert.deepEqual(result.steps.map(step => step.state), ['completed', 'failed', 'pending']);
    assert.equal(result.steps[1].description, '执行服务器时间与任务服务器不同步，请同步执行服务器系统时间后重新申请。');
    assert.equal(result.summary, '二维码获取失败');
  }
});

test('daily execution and completion remain successful after QR expiry without another QR request', () => {
  for (const status of ['running_daily', 'completed'] as const) {
    for (const phase of ['expired', 'query_failed', 'idle'] as const) {
      const current = input(status, { phase, session: phase === 'idle' ? null : { ...session, status: 'expired' } });
      const result = deriveTaskProgress(current);
      assert.deepEqual(result.steps.map(step => step.state), ['completed', 'completed', status === 'completed' ? 'completed' : 'active']);
      assert.equal(result.summary, status === 'completed' ? '任务已完成' : '脚本执行中');
      assert.notEqual(result.tone, 'danger');
    }
  }
});

test('daily failure affects only script, while QR/login preparation failure does not claim script began', () => {
  const daily = input('failed');
  daily.view.run!.startedAt = at;
  daily.view.run!.errorCode = 'daily_failed';
  assert.deepEqual(states(daily), ['completed', 'completed', 'failed']);
  assert.equal(deriveTaskProgress(daily).summary, '脚本执行失败');
  const login = input('failed');
  login.view.run!.errorCode = 'login_timeout';
  assert.deepEqual(states(login), ['completed', 'failed', 'pending']);
  assert.match(deriveTaskProgress(login).steps[1].description, /扫码登录等待超时/);
});

test('mock completed run without daily startedAt never reports script completion', () => {
  const mock = input('completed');
  mock.view.run!.startedAt = null;
  const result = deriveTaskProgress(mock);
  assert.deepEqual(states(mock), ['completed', 'completed', 'pending']);
  assert.equal(result.summary, '模拟流程完成');
  assert.equal(result.steps[2].description, '仅生成二维码，未执行游戏任务');
});

test('previous task progress and logs cannot be associated with a new request or mismatched session', () => {
  const previous = input('running_daily');
  previous.view.task = { ...session, id: 'old-task' };
  previous.view.run!.taskId = 'old-task';
  previous.view.logs = [{ id: '1-0', time: at, level: 'INFO', message: 'old task log' }];
  assert.deepEqual(states(previous), ['completed', 'active', 'pending']);
  assert.deepEqual(selectProgressRun(previous), emptyTaskRun());
  for (const phase of ['restoring', 'submitting', 'query_failed'] as const) {
    const requesting = { ...previous, session: { ...session, id: 'old-task' }, phase, awaitingSubmission: true };
    assert.deepEqual(selectProgressRun(requesting), emptyTaskRun());
    assert.deepEqual(states(requesting), [phase === 'query_failed' ? 'pending' : 'active', 'pending', 'pending']);
    assert.equal(deriveTaskProgress(requesting).taskId, null);
  }
  const refreshed = { ...previous, phase: 'idle' as const, session: null };
  assert.equal(selectProgressRun(refreshed).logs[0].message, 'old task log');
  assert.equal(deriveTaskProgress(refreshed).summary, '脚本执行中');
});

test('QR readiness alone waits for confirmed scan and failed session reasons remain safe without run logs', () => {
  const ready = input(undefined, { phase: 'qr_ready', session: { ...session, status: 'qr_ready' }, qrReady: true });
  assert.deepEqual(states(ready), ['completed', 'completed', 'pending']);
  assert.equal(deriveTaskProgress(ready).summary, '等待扫码');
  assert.equal(deriveTaskProgress(ready).steps[1].description, '用手机 QQ 扫码');
  ready.session!.loginType = 'ios_wechat';
  assert.equal(deriveTaskProgress(ready).steps[1].description, '用手机微信扫码');
  const failed = input(undefined, { phase: 'failed', session: { ...session, status: 'failed', errorCode: 'worker_clock_skew', error: 'private secret' } });
  assert.deepEqual(states(failed), ['completed', 'failed', 'pending']);
  assert.doesNotMatch(JSON.stringify(deriveTaskProgress(failed)), /private secret/);
});

test('accepted sessions keep their associated run after immediate QR read failure or local expiry', () => {
  for (const phase of ['query_failed', 'expired'] as const) {
    const current = input('running_daily', { phase, awaitingSubmission: false });
    assert.equal(selectProgressRun(current).task?.id, session.id);
    assert.equal(deriveTaskProgress(current).summary, '脚本执行中');
    const freshExpired = input(undefined, { phase: 'expired', session: { ...session, status: 'expired' }, awaitingSubmission: false });
    assert.equal(deriveTaskProgress(freshExpired).steps[0].state, 'completed');
    assert.equal(deriveTaskProgress(freshExpired).steps[1].state, 'failed');
  }
});

test('a newly failed session reason takes precedence over a lagging nonterminal run snapshot', () => {
  const current = input('starting_emulator', { phase: 'failed',
    session: { ...session, status: 'failed', errorCode: 'worker_clock_skew' } });
  const result = deriveTaskProgress(current);
  assert.deepEqual(result.steps.map(step => step.state), ['completed', 'failed', 'pending']);
  assert.equal(result.steps[1].description, '执行服务器时间与任务服务器不同步，请同步执行服务器系统时间后重新申请。');
});

test('restored failed login without retained run data never appears to be preparing a new QR', () => {
  const current = input(undefined, { phase: 'idle', session: null,
    view: { ...emptyTaskRun(), task: { ...session, status: 'failed' }, unavailable: true } });
  assert.deepEqual(states(current), ['completed', 'failed', 'pending']);
  assert.equal(deriveTaskProgress(current).summary, '二维码获取失败');
});

test('confirmed authorization ends QR waiting before daily execution and survives the original QR deadline', () => {
  const finishing = input('finishing_login', { phase: 'expired', session: { ...session, status: 'expired' } });
  finishing.view.run!.authorizedAt = at;
  assert.equal(hasGameAuthorization(finishing.view.run), true);
  assert.deepEqual(states(finishing), ['completed', 'completed', 'active']);
  assert.equal(deriveTaskProgress(finishing).summary, '正在进入游戏');
  assert.equal(deriveTaskProgress({ ...finishing, phase: 'idle', session: null }).summary, '正在进入游戏');
  finishing.view.run!.status = 'failed';
  finishing.view.run!.errorCode = 'login_finish_timeout';
  assert.equal(hasGameAuthorization(finishing.view.run), true);
  assert.deepEqual(states(finishing), ['completed', 'completed', 'failed']);
  assert.equal(deriveTaskProgress(finishing).steps[2].description, '扫码授权已完成，但进入游戏超时，请重新申请。');
  assert.equal(hasGameAuthorization(input('waiting_scan').view.run), false);
  const mock = input('completed'); mock.view.run!.startedAt = null;
  assert.equal(hasGameAuthorization(mock.view.run), false);
  assert.equal(hasGameAuthorization(input('running_daily').view.run), true);
});

test('首次秘境完成后继续扫荡显示初步完成，二维码过期或刷新恢复不覆盖进度', () => {
  for (const phase of ['queued', 'expired', 'query_failed', 'idle'] as const) {
    const current = input('running_daily', { phase, session: phase === 'idle' ? null : { ...session, status: 'expired' } });
    current.view.run!.secretRealmCompletedAt = at;
    const progress = deriveTaskProgress(current);
    assert.equal(progress.summary, '日常任务已初步完成');
    assert.equal(progress.tone, 'success');
    assert.deepEqual(progress.steps.map(step => step.state), ['completed', 'completed', 'active']);
    assert.match(`${progress.steps[2].description} ${progress.hint}`, /扫荡.*秘境扫荡券/);
  }
});

test('秘境仅刷一次完成标记到达后显示正在结算结束，完整终态仍显示任务已完成', () => {
  for (const phase of ['queued', 'expired', 'query_failed', 'idle'] as const) {
    const current = input('running_daily', { phase, session: phase === 'idle' ? null : { ...session, status: 'expired' } });
    current.view.task = { ...current.view.task!, userOptions: { equipmentStamina: true, secretRealmMode: 'once' } };
    current.view.run!.secretRealmCompletedAt = at;
    const progress = deriveTaskProgress(current);
    assert.equal(progress.summary, '日常任务已初步完成');
    assert.equal(progress.steps[2].state, 'active');
    const explanation = `${progress.steps[2].description} ${progress.hint}`;
    assert.match(explanation, /完成一次秘境探险/);
    assert.match(explanation, /结算.*结束/);
    assert.doesNotMatch(explanation, /还在扫荡|未用完|剩余.*扫荡/);
    current.view.run!.status = 'completed';
    current.view.run!.finishedAt = at;
    assert.equal(deriveTaskProgress(current).summary, '任务已完成');
    assert.deepEqual(states(current), ['completed', 'completed', 'completed']);
  }
});

test('不刷秘境模式忽略旧秘境完成标记，完整日常完成仍正常显示', () => {
  for (const status of ['running_daily', 'failed', 'interrupted', 'completed'] as const) {
    const current = input(status);
    current.view.task = { ...current.view.task!, userOptions: { equipmentStamina: false, secretRealmMode: 'skip' } };
    Object.assign(current.view.run!, { startedAt: at, secretRealmCompletedAt: at,
      ...(status === 'failed' ? { errorCode: 'daily_timeout' } : {}) });
    const progress = deriveTaskProgress(current);
    assert.equal(progress.summary, status === 'completed' ? '任务已完成' : status === 'running_daily' ? '脚本执行中' : '脚本执行失败');
    assert.equal(progress.steps[2].state, status === 'completed' ? 'completed' : status === 'running_daily' ? 'active' : 'failed');
    assert.doesNotMatch(`${progress.steps[2].description} ${progress.hint}`, /秘境|扫荡券|初步完成/);
  }
});

test('单次秘境结算后的超时或异常不声称仍有后续秘境扫荡', () => {
  for (const errorCode of ['daily_timeout', 'daily_failed']) {
    const current = input('failed');
    current.view.task = { ...current.view.task!, userOptions: { equipmentStamina: true, secretRealmMode: 'once' } };
    Object.assign(current.view.run!, { startedAt: at, secretRealmCompletedAt: at, errorCode });
    const progress = deriveTaskProgress(current);
    assert.equal(progress.summary, '任务已完成');
    assert.equal(progress.steps[2].state, 'completed');
    assert.equal(progress.tone, 'success');
    assert.doesNotMatch(`${progress.steps[2].description} ${progress.hint}`, /剩余秘境扫荡|后续秘境扫荡|还在扫荡/);
  }
});

test('完成过秘境后达到执行时限标记已完成，并说明扫荡已经停止', () => {
  const current = input('failed');
  Object.assign(current.view.run!, { startedAt: at, secretRealmCompletedAt: at, errorCode: 'daily_timeout' });
  const progress = deriveTaskProgress(current);
  assert.equal(progress.summary, '任务已完成');
  assert.equal(progress.tone, 'success');
  assert.deepEqual(progress.steps.map(step => step.state), ['completed', 'completed', 'completed']);
  const explanation = `${progress.steps[2].description} ${progress.hint}`;
  assert.match(explanation, /执行时限|时间上限|执行时间/);
  assert.match(explanation, /扫荡.*停止|停止.*扫荡/);
  assert.doesNotMatch(explanation, /还在扫荡|仍在扫荡/);
});

test('首次秘境完成后的异常终态均保留已完成，原始状态不被修改', () => {
  const completed = input('completed');
  completed.view.run!.secretRealmCompletedAt = at;
  assert.equal(deriveTaskProgress(completed).summary, '任务已完成');
  assert.deepEqual(states(completed), ['completed', 'completed', 'completed']);
  for (const status of ['failed', 'interrupted', 'expired'] as const) {
    const current = input(status);
    Object.assign(current.view.run!, { startedAt: at, secretRealmCompletedAt: at, errorCode: 'daily_failed' });
    const progress = deriveTaskProgress(current);
    assert.equal(progress.summary, '任务已完成');
    assert.equal(progress.steps[2].state, 'completed');
    assert.equal(progress.tone, 'success');
    const explanation = `${progress.steps[2].description} ${progress.hint}`;
    assert.match(explanation, /日常任务已完成/);
    assert.match(explanation, /扫荡已停止.*执行记录/);
    assert.equal(current.view.run!.status, status);
    assert.equal(current.view.run!.errorCode, 'daily_failed');
  }
});

test('缺首次完成标记、未开始日常及新申请均不能继承其他任务的初步完成', () => {
  const oldVersion = input('failed');
  Object.assign(oldVersion.view.run!, { startedAt: at, errorCode: 'daily_timeout' });
  assert.equal(deriveTaskProgress(oldVersion).summary, '脚本执行失败');
  const beforeStart = input('running_daily');
  Object.assign(beforeStart.view.run!, { startedAt: null, secretRealmCompletedAt: at });
  assert.notEqual(deriveTaskProgress(beforeStart).summary, '日常任务已初步完成');
  const previous = input('running_daily');
  previous.view.task = { ...session, id: 'old-task' };
  Object.assign(previous.view.run!, { taskId: 'old-task', secretRealmCompletedAt: at });
  assert.deepEqual(selectProgressRun(previous), emptyTaskRun());
  assert.notEqual(deriveTaskProgress(previous).summary, '日常任务已初步完成');
  const submitting = { ...previous, session: previous.view.task as Session, phase: 'submitting' as const, awaitingSubmission: true };
  assert.deepEqual(selectProgressRun(submitting), emptyTaskRun());
  assert.equal(deriveTaskProgress(submitting).taskId, null);
});

test('周胜任务在准备、执行和完成阶段保持独立语义，不继承秘境初步完成', () => {
  const options = { equipmentStamina: true, secretRealmMode: 'all' as const, mainTask: 'arena_weekly' as const };
  for (const status of [undefined, 'finishing_login', 'running_daily', 'completed'] as const) {
    const current = input(status);
    current.view.task = { ...session, userOptions: options };
    if (current.view.run) current.view.run.secretRealmCompletedAt = at;
    const progress = deriveTaskProgress(current);
    assert.equal(progress.mainTask, 'arena_weekly');
    assert.doesNotMatch(JSON.stringify(progress), /日常|秘境|初步完成/);
    assert.equal(deriveDailyCompletion(current.view.run, options), null);
    if (status === 'running_daily') {
      assert.equal(progress.summary, '周胜任务执行中');
      assert.equal(progress.steps[2].state, 'active');
    }
    if (status === 'completed') assert.equal(progress.steps[2].state, 'completed');
  }
  const fresh = deriveTaskProgress(input(undefined, { phase: 'idle', session: null, view: emptyTaskRun(), mainTask: 'arena_weekly' }));
  assert.equal(fresh.mainTask, 'arena_weekly');
  assert.match(fresh.steps[2].description, /周胜/);
});

test('主任务选择只作用于新申请，历史日常和周胜各自按已提交选项显示', () => {
  const dailyHistory = input('running_daily', { phase: 'idle', session: null, mainTask: 'arena_weekly' });
  assert.equal(deriveTaskProgress(dailyHistory).mainTask, 'daily');
  assert.match(deriveTaskProgress(dailyHistory).steps[2].description, /日常/);
  const arenaHistory = input('running_daily', { phase: 'idle', session: null, mainTask: 'daily' });
  arenaHistory.view.task = { ...session,
    userOptions: { equipmentStamina: true, secretRealmMode: 'all', mainTask: 'arena_weekly' } };
  assert.equal(deriveTaskProgress(arenaHistory).mainTask, 'arena_weekly');
  assert.doesNotMatch(JSON.stringify(deriveTaskProgress(arenaHistory)), /日常|秘境/);
  const newRequest = input(undefined, { view: emptyTaskRun(), session: { ...session,
    userOptions: { equipmentStamina: true, secretRealmMode: 'all', mainTask: 'arena_weekly' } } });
  assert.equal(deriveTaskProgress(newRequest).mainTask, 'arena_weekly');
  const submitting = { ...dailyHistory, phase: 'submitting' as const, awaitingSubmission: true };
  assert.equal(deriveTaskProgress(submitting).mainTask, 'arena_weekly');
});

test('团本展示当前组队或战斗阶段，退房重试可以回到准备阶段', () => {
  const current = input('running_daily');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'ten_tails' } };
  for (const [actionIndex, stage] of [[0, '准备挑战'], [1, '组队匹配'], [2, '第一阶段'], [0, '准备挑战'],
    [1, '组队匹配'], [2, '第一阶段'], [3, '第二阶段'], [4, '第三阶段'], [5, '通关结算']] as const) {
    Object.assign(current.view.run!, { actionIndex, actionTotal: 5 });
    const result = deriveTaskProgress(current);
    assert.equal(result.hint, `团队副本「十尾人柱力」 · ${stage}`);
    assert.equal(result.summary, '团队副本执行中');
  }
  Object.assign(current.view.run!, { actionIndex: 1, actionTotal: 1 });
  assert.doesNotMatch(deriveTaskProgress(current).hint, /组队匹配|通关结算/);
});

test('忍界大战第四阶段和通关分开显示，未确认用券时显示跳过', () => {
  const current = input('running_daily');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'shinobi_war', teamRaidRulesVersion: 2 } };
  Object.assign(current.view.run!, { actionIndex: 5, actionTotal: 6 });
  current.view.logs.push({ id: '1-0', level: 'INFO', time: at, actionIndex: 0, actionTotal: 6,
    message: '忍界大战战斗第 1/2 次重试，重新匹配进房' });
  assert.equal(deriveTaskProgress(current).hint, '团队副本「忍界大战 · 修罗」 · 战斗第 1/2 次重试 · 第四阶段');
  Object.assign(current.view.run!, { actionIndex: 6 });
  assert.match(deriveTaskProgress(current).hint, /通关结算/);
  Object.assign(current.view.run!, { status: 'completed', actionIndex: 0 });
  current.view.logs[0].message = '忍界大战未能确认所选副本仅消耗 1 张挑战券，取消并返回';
  assert.equal(deriveTaskProgress(current).summary, '本次团本已跳过');
  assert.match(deriveTaskProgress(current).hint, /已取消，未消耗挑战券/);
});

test('入口直接重连已在打的团本时，即使执行日志未到也提示等待旧局结束', () => {
  const current = input('completed');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'ten_tails' } };
  Object.assign(current.view.run!, { actionIndex: 0, actionTotal: 5, raidAlreadyRunning: true });
  assert.equal(deriveTaskProgress(current).summary, '本次团本已跳过');
  assert.equal(deriveTaskProgress(current).hint, '您有正在进行的团本，脚本无法自动完成本次任务。请等待团本结束后再申请。');
});

test('团本进度只统计明确的重试，匹配中退出广告房或久等换房不计次', () => {
  const current = input('running_daily');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'ten_tails' } };
  Object.assign(current.view.run!, { actionIndex: 1, actionTotal: 5 });
  const add = (actionIndex: number, message: string) => current.view.logs.push({
    id: `${current.view.logs.length + 1}-0`, level: 'INFO', time: at, message, actionIndex, actionTotal: 5,
  });
  add(1, '十尾人柱力识别到拉客广告，退出当前队伍');
  add(1, '十尾人柱力正在匹配，等待加入队伍');
  assert.doesNotMatch(deriveTaskProgress(current).hint, /重试/);
  add(0, '十尾人柱力第 1/2 次重试，重新匹配进房');
  add(1, '十尾人柱力满员后等了 15 秒仍未开团，退出当前队伍');
  assert.match(deriveTaskProgress(current).hint, /第 1\/2 次重试 · 组队匹配/);
  add(0, '十尾人柱力第 2/2 次重试，重新匹配进房');
  add(0, '十尾人柱力继续已开启的挑战');
  Object.assign(current.view.run!, { actionIndex: 4 });
  assert.match(deriveTaskProgress(current).hint, /第 2\/2 次重试 · 第三阶段/);
  add(0, '十尾人柱力组队第 2/2 次重试，重新匹配进房');
  Object.assign(current.view.run!, { actionIndex: 1 });
  assert.match(deriveTaskProgress(current).hint, /组队第 2\/2 次重试 · 组队匹配/);
  add(0, '十尾人柱力战斗第 1/2 次重试，重新匹配进房');
  add(1, '十尾人柱力识别到拉客广告，退出当前队伍');
  Object.assign(current.view.run!, { actionIndex: 4 });
  assert.match(deriveTaskProgress(current).hint, /战斗第 1\/2 次重试 · 第三阶段/);
  current.view.task = session;
  assert.doesNotMatch(deriveTaskProgress(current).hint, /重试|第三阶段/);
});

test('团本登录遇到圣诞袜时提示玩家自行选择，不要求反复扫码', () => {
  const current = input('failed');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'tailed_beasts' } };
  Object.assign(current.view.run!, { authorizedAt: at, errorCode: 'raid_login_choice' });
  const result = deriveTaskProgress(current);
  assert.deepEqual(result.steps.map(step => step.state), ['completed', 'completed', 'failed']);
  assert.match(result.steps[2].description, /圣诞袜.*未代选.*游戏内完成选择/);
  assert.doesNotMatch(result.steps[2].description, /扫码|超时/);
});

test('跳过的团本按执行端记录解释原因，不把缺少日志当作无券', () => {
  const current = input('completed');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'limbo' } };
  Object.assign(current.view.run!, { actionIndex: 0, actionTotal: 5 });
  assert.match(deriveTaskProgress(current).hint, /执行日志/);
  for (const [message, hint] of [
    ['轮墓边狱未确认有剩余挑战券，跳过', /未能确认有剩余挑战券/],
    ['轮墓边狱今日已无奖励，取消并返回', /没有奖励，已取消/],
    ['轮墓边狱不允许本次扣券，取消并返回', /未再次消耗挑战券/],
    ['剩余时间不足，跳过轮墓边狱', /剩余时间不足/],
  ] as const) {
    current.view.logs.push({ id: current.view.logs.length + '-0', time: at, level: 'INFO', actionIndex: 0, actionTotal: 5, message });
    assert.match(deriveTaskProgress(current).hint, hint);
  }
  Object.assign(current.view.run!, { actionIndex: 5 });
  assert.doesNotMatch(deriveTaskProgress(current).hint, /剩余时间|未开团|挑战券/);
});

test('团本入口不可用时只提示所选副本的等级要求，不推断玩家等级', () => {
  for (const [teamRaidMode, name, level, reason] of [
    ['shinobi_war', '忍界大战', 130, '未能选中'],
    ['tailed_beasts', '尾兽战场', 140, '未在列表中显示'],
    ['ten_tails', '十尾人柱力', 150, '未能开启挑战'],
    ['limbo', '轮墓边狱', 160, '未在列表中显示'],
  ] as const) {
    const current = input('completed');
    current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
      mainTask: 'team_raid', teamRaidMode } };
    const actionTotal = teamRaidMode === 'shinobi_war' ? 6 : 5;
    Object.assign(current.view.run!, { actionIndex: 0, actionTotal });
    const message = `${name}${reason}，跳过本次团本。请确认角色已达 ${level} 级并已解锁该副本`;
    current.view.logs.push({ id: '1-0', time: at, level: 'INFO', actionIndex: 1, actionTotal, message });
    current.view.logs.push({ id: '2-0', time: at, level: 'INFO', actionIndex: 0, actionTotal,
      message: '佩恩入侵未能选中，跳过本次团本' });
    assert.match(deriveTaskProgress(current).hint, /执行日志/);
    current.view.logs.push({ id: '3-0', time: at, level: 'INFO', actionIndex: 0, actionTotal, message });
    const result = deriveTaskProgress(current);
    assert.equal(result.summary, '本次团本已跳过');
    assert.match(result.hint, new RegExp(`${name}.*${level} 级.*未消耗挑战券`));
    assert.doesNotMatch(result.hint, /等级不足|角色未达到|已通关/);
  }
});

test('只有游戏明确拒绝当前副本且券数没变才展示等级不足', () => {
  for (const [teamRaidMode, name, level] of [
    ['ten_tails', '十尾人柱力', 150], ['limbo', '轮墓边狱', 160],
  ] as const) {
    const current = input('completed');
    current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
      mainTask: 'team_raid', teamRaidMode } };
    Object.assign(current.view.run!, { actionIndex: 0, actionTotal: 5 });
    const message = `${name}未达到开放等级，跳过本次团本。请确认角色已达 ${level} 级并已解锁该副本`;
    current.view.logs.push({ id: '1-0', time: at, level: 'INFO', actionIndex: 1, message });
    current.view.logs.push({ id: '2-0', time: at, level: 'INFO', actionIndex: 0,
      message: '尾兽战场未达到开放等级，跳过本次团本' });
    assert.doesNotMatch(deriveTaskProgress(current).hint, /等级不足/);
    current.view.logs.push({ id: '3-0', time: at, level: 'INFO', actionIndex: 0, message });
    const result = deriveTaskProgress(current);
    assert.equal(result.summary, '本次团本已跳过');
    assert.equal(result.hint, `「${name}」需要 ${level} 级。游戏提示角色等级不足，本次未消耗挑战券。`);
  }
});

test('只有在准备阶段正常结束的团本显示已跳过，失败和领奖不显示跳过', () => {
  const current = input('completed');
  current.view.task = { ...session, userOptions: { equipmentStamina: true, secretRealmMode: 'all',
    mainTask: 'team_raid', teamRaidMode: 'ten_tails' } };
  Object.assign(current.view.run!, { actionIndex: 0, actionTotal: 5 });
  assert.equal(deriveTaskProgress(current).summary, '本次团本已跳过');
  Object.assign(current.view.run!, { status: 'failed', errorCode: 'daily_failed' });
  assert.equal(deriveTaskProgress(current).summary, '团队副本执行失败');
  Object.assign(current.view.run!, { status: 'completed', actionIndex: 5 });
  assert.equal(deriveTaskProgress(current).summary, '任务已完成');
  Object.assign(current.view.run!, { actionIndex: 0, actionTotal: 1 });
  assert.equal(deriveTaskProgress(current).summary, '任务已完成');
});

test('十尾人柱力的执行、失败和完成状态独立于日常与周胜', () => {
  for (const [status, errorCode] of [['running_daily'], ['failed', 'daily_timeout'], ['failed', 'daily_failed'], ['completed']] as const) {
    const current = input(status);
    current.view.task = { ...session, userOptions: { mainTask: 'team_raid', teamRaidMode: 'ten_tails',
      equipmentStamina: true, secretRealmMode: 'all' } };
    Object.assign(current.view.run!, { startedAt: at, secretRealmCompletedAt: at, errorCode });
    const progress = deriveTaskProgress(current);
    assert.equal(progress.mainTask, 'team_raid');
    assert.doesNotMatch(JSON.stringify(progress), /日常|秘境|周胜|初步完成/);
    assert.match(progress.steps[2].description, /团队副本/);
    if (status === 'running_daily') assert.match(progress.steps[2].description, /十尾人柱力/);
    if (status === 'completed') assert.equal(progress.tone, 'success');
    if (status === 'failed') {
      assert.equal(progress.tone, 'danger');
      assert.match(progress.hint, errorCode === 'daily_timeout' ? /执行超时/ : /执行失败/);
    }
  }
});

test('周胜兼容旧执行失败与超时代码，失败仍然保留且不显示日常完成语义', () => {
  for (const errorCode of ['daily_failed', 'daily_timeout']) {
    const current = input('failed');
    current.view.task = { ...session,
      userOptions: { equipmentStamina: true, secretRealmMode: 'all', mainTask: 'arena_weekly' } };
    Object.assign(current.view.run!, { startedAt: at, secretRealmCompletedAt: at, errorCode });
    const progress = deriveTaskProgress(current);
    assert.equal(progress.tone, 'danger');
    assert.equal(progress.steps[2].state, 'failed');
    assert.equal(progress.summary, '周胜任务执行失败');
    assert.doesNotMatch(JSON.stringify(progress), /日常|秘境|初步完成/);
    assert.match(progress.steps[2].description, errorCode === 'daily_timeout' ? /周胜任务执行超时/ : /周胜任务执行失败/);
  }
});
