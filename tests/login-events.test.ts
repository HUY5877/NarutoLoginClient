import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { LoginEvent, LoginEventStore } from '../src/server/database.js';
import { ApiError } from '../src/server/errors.js';
import { LoginEventService } from '../src/server/login-events.js';
import type { Submission, Task } from '../src/server/queue.js';
import { loginFailure } from '../src/shared/task-errors.js';
import type { UserOptions } from '../src/shared/user-options.js';

function fixture() {
  let time = Date.now();
  const records = new Map<string, LoginEvent>();
  const queue = new Map<string, Task>();
  const submissions: Submission[] = [];
  const store: LoginEventStore = {
    initialize: async () => {},
    async reserve(candidate, now) {
      for (const record of records.values()) {
        if (record.userId === candidate.userId && !record.finishedAt && Date.parse(record.expiresAt) <= +now) {
          record.status = 'expired'; record.finishedAt = now.toISOString();
        }
      }
      const same = [...records.values()].find(r => r.userId === candidate.userId && r.requestId === candidate.requestId);
      if (same) return { ...same };
      const active = await this.getActive(candidate.userId, now);
      if (active) return active;
      records.set(candidate.id, { ...candidate });
      return { ...candidate };
    },
    async getActive(userId, now) {
      const record = [...records.values()].find(r => r.userId === userId && !r.finishedAt && Date.parse(r.expiresAt) > +now);
      return record ? { ...record } : null;
    },
    async getEvent(id, userId) { const r = records.get(id); return r?.userId === userId ? { ...r } : null; },
    async getLatestForUser(userId) {
      return [...records.values()].filter(r => r.userId === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0] ?? null;
    },
    async markDispatched(id, _userId, now) { records.get(id)!.dispatchedAt = now.toISOString(); },
    async markCancelled(id, _userId, now) {
      Object.assign(records.get(id)!, { cancelled: true, status: 'failed', finishedAt: now.toISOString() });
    },
    async updateStatus(id, _userId, status, now) {
      const record = records.get(id)!;
      record.status = status;
      if (['failed', 'expired'].includes(status)) record.finishedAt = now.toISOString();
    },
  };
  const tasks = {
    async enqueue(task: Submission) {
      assert(records.has(task.id), 'event must be durable before enqueue');
      submissions.push(task);
      if (!queue.has(task.id)) queue.set(task.id, {
        id: task.id, status: 'queued', createdAt: task.createdAt, expiresAt: task.expiresAt, simulation: true,
      });
    },
    async getForUser(id: string, userId: string) {
      const task = queue.get(id);
      if (!task || records.get(id)?.userId !== userId) throw new ApiError(404, 'missing');
      return { ...task };
    },
  };
  const service = () => new LoginEventService({ sessionTtlMs: 120000 }, { store, tasks, now: () => time });
  return { records, queue, submissions, store, tasks, service, advance(ms: number) { time += ms; } };
}

test('日常和周胜取消校验归属，重复请求不派发，旧申请不能刷新，可以发起新申请', async () => {
  for (const mainTask of ['daily', 'arena_weekly'] as const) {
    const f = fixture(), owner = randomUUID(), requestId = randomUUID();
    let calls = 0;
    Object.assign(f.tasks, { cancel: async (event: LoginEvent) => {
      calls++;
      assert.equal(event.userId, owner);
      assert.equal(event.userOptions.mainTask, mainTask);
      Object.assign(f.queue.get(event.id)!, { runStatus: 'interrupted', status: 'failed', errorCode: 'user_cancelled' });
    } });
    const service = f.service();
    const task = await service.create(owner, requestId, { mainTask, equipmentStamina: true, secretRealmMode: 'all' });
    await assert.rejects(service.cancel(task.id, randomUUID()), { code: 'TASK_RUN_NOT_FOUND' });
    assert.equal(calls, 0);
    const expected = { taskId: task.id, status: 'interrupted' };
    assert.deepEqual(await service.cancel(task.id, owner), expected);
    assert.deepEqual(await service.cancel(task.id, owner), expected);
    assert.equal(calls, 1);
    assert.equal(await service.getActive(owner), null);
    assert.equal((await service.refresh(task.id, owner)).errorCode, 'user_cancelled');
    assert.equal((await service.create(owner, requestId)).errorCode, 'user_cancelled');
    assert.equal(f.submissions.length, 1);
    assert.notEqual((await service.create(owner, randomUUID())).id, task.id);
  }
});

test('恢复和复用始终沿用首次渠道，下一次新申请可选择另一渠道', async () => {
  for (const loginType of ['android_qq', 'ios_qq', 'android_wechat', 'ios_wechat'] as const) {
    const f = fixture(), userId = randomUUID(), requestId = randomUUID();
    const original = await f.service().create(userId, requestId, { equipmentStamina: false, secretRealmMode: 'once' }, loginType);
    assert.equal(original.loginType, loginType);
    assert.equal(f.records.get(original.id)?.loginType, loginType);
    assert.equal(f.submissions[0].loginType, loginType);
    assert.equal((await f.service().getForUser(original.id, userId)).loginType, loginType);
    assert.equal((await f.service().create(userId, randomUUID(), undefined, 'android_qq')).loginType, loginType);
    f.advance(120_001);
    const next = await f.service().create(userId, randomUUID(), undefined, 'ios_wechat');
    assert.notEqual(next.id, original.id);
    assert.equal(next.loginType, 'ios_wechat');
  }
});

test('事件先持久化再入队，刷新与新的服务实例恢复相同申请且不暴露内部凭据', async () => {
  const f = fixture(), userId = randomUUID(), requestId = randomUUID();
  const task = await f.service().create(userId, requestId);
  assert.equal(f.records.size, 1);
  assert.equal(f.records.get(task.id)?.requestId, requestId);
  assert.equal(f.submissions.length, 1);
  assert.deepEqual(await f.service().getActive(userId), task);
  assert.deepEqual(await f.service().create(userId, requestId), task);
  assert.deepEqual(await f.service().create(userId, randomUUID()), task);
  assert.equal(f.submissions.length, 1);
  assert(!('accessToken' in task)); assert(!('userId' in task));
});

test('Redis已接收但响应丢失时，读取事件以相同ID及凭据重试而不创建第二条任务', async () => {
  const f = fixture(), userId = randomUUID(), requestId = randomUUID();
  const enqueue = f.tasks.enqueue;
  let first = true;
  f.tasks.enqueue = async task => {
    await enqueue(task);
    if (first) { first = false; throw new ApiError(503, 'lost reply'); }
  };
  await assert.rejects(f.service().create(userId, requestId), { status: 503 });
  const before = [...f.records.values()][0];
  assert.equal(before.dispatchedAt, null);
  f.queue.get(before.id)!.status = 'opening_game';
  const recovered = await f.service().getActive(userId);
  assert.equal(recovered?.id, before.id);
  assert.equal(recovered?.status, 'opening_game');
  assert.equal(f.submissions.length, 2);
  assert.equal(f.submissions[0].id, f.submissions[1].id);
  assert.equal(f.submissions[0].accessToken, f.submissions[1].accessToken);
  assert.equal(f.queue.size, 1);
  assert.equal(f.records.size, 1);
  assert(f.records.get(before.id)?.dispatchedAt);
});

test('确认投递写数据库失败后，恢复仍使用同一事件，不丢失原申请', async () => {
  const f = fixture(), userId = randomUUID();
  const mark = f.store.markDispatched;
  f.store.markDispatched = async () => { throw new Error('private database URL'); };
  await assert.rejects(f.service().create(userId, randomUUID()), { code: 'LOGIN_EVENTS_UNAVAILABLE' });
  f.store.markDispatched = mark;
  const result = await f.service().getActive(userId);
  assert(result);
  assert.equal(f.queue.size, 1);
  assert.equal(f.records.size, 1);
});

test('已投递事件在Redis记录丢失后仍阻止新申请，不再次入队', async () => {
  const f = fixture(), userId = randomUUID();
  const task = await f.service().create(userId, randomUUID());
  f.queue.clear();
  await assert.rejects(f.service().getActive(userId), { status: 503, code: 'TASK_STATE_UNAVAILABLE' });
  await assert.rejects(f.service().create(userId, randomUUID()), { status: 503, code: 'TASK_STATE_UNAVAILABLE' });
  assert.equal(f.submissions.length, 1);
  assert.equal(f.records.size, 1);
});

test('活动索引丢失且新失败记录遮住旧周胜时，仍复用旧运行任务', async () => {
  const f = fixture(), userId = randomUUID();
  const original = await f.service().create(userId, randomUUID(), { mainTask: 'arena_weekly', equipmentStamina: true, secretRealmMode: 'all' });
  Object.assign(f.queue.get(original.id)!, { status: 'qr_ready', runStatus: 'running_daily', loginAuthorized: true });
  f.advance(1_200_000);
  const newer: LoginEvent = { ...f.records.get(original.id)!, id: randomUUID(), requestId: randomUUID(),
    createdAt: new Date(Date.parse(original.createdAt) + 600_000).toISOString(), status: 'failed', finishedAt: original.createdAt };
  f.records.set(newer.id, newer);
  f.queue.set(newer.id, { ...original, id: newer.id, status: 'failed', runStatus: 'failed' });
  f.store.getRecentForUser = async () => [newer, f.records.get(original.id)!];
  assert.equal((await f.service().getActive(userId))?.id, original.id);
  assert.equal((await f.service().create(userId, randomUUID())).id, original.id);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.records.size, 2);
});

test('无活动任务的新申请把可信历史编号交给入队原子复查', async () => {
  const f = fixture(), userId = randomUUID();
  const old = await f.service().create(userId, randomUUID());
  f.queue.get(old.id)!.status = 'failed';
  f.records.get(old.id)!.status = 'failed';
  f.records.get(old.id)!.finishedAt = old.createdAt;
  f.store.getRecentForUser = async () => [f.records.get(old.id)!];
  const enqueue = f.tasks.enqueue;
  let checked: readonly string[] = [];
  f.tasks.enqueue = async (submission, previousTaskIds: readonly string[] = []) => {
    checked = previousTaskIds;
    await enqueue(submission);
  };
  const next = await f.service().create(userId, randomUUID());
  assert.notEqual(next.id, old.id);
  assert.deepEqual(checked, [old.id]);
});

test('直接恢复未投递申请也携带可信历史，不绕过同账号运行检查', async () => {
  const f = fixture(), userId = randomUUID();
  const original = await f.service().create(userId, randomUUID());
  const pending: LoginEvent = { ...f.records.get(original.id)!, id: randomUUID(), requestId: randomUUID(), dispatchedAt: null };
  f.records.set(pending.id, pending);
  f.store.getRecentForUser = async () => [pending, f.records.get(original.id)!];
  const enqueue = f.tasks.enqueue;
  let checked: readonly string[] = [];
  f.tasks.enqueue = async (submission, previousTaskIds: readonly string[] = []) => {
    checked = previousTaskIds;
    await enqueue(submission);
  };
  await f.service().getForUser(pending.id, userId);
  assert(checked.includes(original.id));
});

test('过期事件停止显示；重放旧requestId仍返回过期，新的requestId才创建新任务', async () => {
  const f = fixture(), userId = randomUUID(), requestId = randomUUID();
  const task = await f.service().create(userId, requestId);
  f.advance(120001);
  assert.equal(await f.service().getActive(userId), null);
  assert.equal((await f.service().getForUser(task.id, userId)).status, 'expired');
  const replay = await f.service().create(userId, requestId);
  assert.equal(replay.id, task.id); assert.equal(replay.status, 'expired');
  assert.equal(f.submissions.length, 1);
  assert.notEqual((await f.service().create(userId, randomUUID())).id, task.id);
});

test('排队期限已过但实例仍有效时复用同一任务，刷新不入队且先验证任务所有权', async () => {
  const f = fixture(), userId = randomUUID();
  const task = await f.service().create(userId, randomUUID());
  const leased = { ...task, status: 'qr_ready' as const, expiresAt: new Date(Date.parse(task.createdAt) + 660000).toISOString() };
  f.queue.set(task.id, leased);
  f.advance(130000);
  let refreshCalls = 0;
  const service = new LoginEventService({ sessionTtlMs: 120000 }, { store: f.store,
    tasks: { ...f.tasks, getActive: async () => leased, requestRefresh: async () => { refreshCalls++; return leased; } },
    now: () => Date.parse(task.createdAt) + 130000 });
  assert.equal((await service.create(userId, randomUUID())).id, task.id);
  assert.equal((await service.getActive(userId))?.id, task.id);
  assert.equal((await service.refresh(task.id, userId)).id, task.id);
  await assert.rejects(service.refresh(task.id, randomUUID()), { status: 404 });
  assert.equal(refreshCalls, 1); assert.equal(f.submissions.length, 1); assert.equal(f.records.size, 1);
});

test('数据库分发确认丢失且原排队期限已过时，恢复工作进程租期而不重复入队', async () => {
  const f = fixture(), userId = randomUUID();
  const mark = f.store.markDispatched;
  f.store.markDispatched = async () => { throw new Error('database temporarily unavailable'); };
  await assert.rejects(f.service().create(userId, randomUUID()), { status: 503 });
  const event = [...f.records.values()][0];
  assert.equal(event.dispatchedAt, null);
  f.queue.set(event.id, { ...f.queue.get(event.id)!, status: 'qr_ready',
    expiresAt: new Date(Date.parse(event.createdAt) + 660000).toISOString() });
  f.store.markDispatched = mark;
  f.advance(130000);
  assert.equal((await f.service().getForUser(event.id, userId)).status, 'qr_ready');
  assert(f.records.get(event.id)?.dispatchedAt);
  assert.equal(f.submissions.length, 1);
});

test('工作进程失败会持久化并释放当前事件，用户可发起下一次申请', async () => {
  const f = fixture(), userId = randomUUID();
  const task = await f.service().create(userId, randomUUID());
  f.queue.get(task.id)!.status = 'failed';
  assert.equal(await f.service().getActive(userId), null);
  assert.equal(f.records.get(task.id)?.status, 'failed');
  assert(f.records.get(task.id)?.finishedAt);
  assert.notEqual((await f.service().create(userId, randomUUID())).id, task.id);
});

test('跨账户不能恢复或读取事件；数据库查询失败不能伪装没有活跃申请', async () => {
  const f = fixture(), userId = randomUUID(), other = randomUUID();
  const task = await f.service().create(userId, randomUUID());
  assert.equal(await f.service().getActive(other), null);
  await assert.rejects(f.service().getForUser(task.id, other), { status: 404 });
  f.store.getLatestForUser = async () => { throw new Error('private connection'); };
  await assert.rejects(f.service().getActive(userId), { status: 503, code: 'LOGIN_EVENTS_UNAVAILABLE' });
});

test('主任务和日常选项先持久化，丢失投递响应后的重试和有效事件复用始终沿用原选择', async () => {
  const f = fixture(), userId = randomUUID(), requestId = randomUUID();
  const enqueue = f.tasks.enqueue;
  let first = true;
  f.tasks.enqueue = async task => {
    await enqueue(task);
    if (first) { first = false; throw new ApiError(503, 'lost reply'); }
  };
  const original: UserOptions = { mainTask: 'arena_weekly', equipmentStamina: false, secretRealmMode: 'once' };
  const selected = { ...original };
  await assert.rejects(f.service().create(userId, requestId, selected), { status: 503 });
  selected.mainTask = 'daily';
  selected.equipmentStamina = true;
  selected.secretRealmMode = 'skip';
  const recovered = await f.service().create(userId, requestId, selected);
  assert.deepEqual(recovered.userOptions, original);
  assert.deepEqual(f.records.get(recovered.id)?.userOptions, original);
  assert.equal(f.submissions.length, 2);
  for (const submission of f.submissions) assert.deepEqual(submission.userOptions, original);
  assert.deepEqual((await f.service().create(userId, randomUUID(), selected)).userOptions, original);
  assert.deepEqual((await f.service().getForUser(recovered.id, userId)).userOptions, original);
  assert.equal(f.queue.size, 1);
  assert.equal(f.submissions.length, 2);
  // Missing state blocks new work; the durable settings survive and are not replayed.
  f.queue.clear();
  await assert.rejects(f.service().getActive(userId), { status: 503, code: 'TASK_STATE_UNAVAILABLE' });
  assert.deepEqual(f.records.get(recovered.id)?.userOptions, original);
  assert.equal(f.submissions.length, 2);
  f.advance(120001);
  await assert.rejects(f.service().create(userId, randomUUID(), selected), { status: 503, code: 'TASK_STATE_UNAVAILABLE' });
  // A confirmed failure lets a user select fresh settings for the next task.
  f.records.get(recovered.id)!.status = 'failed';
  f.records.get(recovered.id)!.finishedAt = new Date().toISOString();
  const next = await f.service().create(userId, randomUUID(), selected);
  assert.notEqual(next.id, recovered.id);
  assert.deepEqual(next.userOptions, { mainTask: 'daily', equipmentStamina: true, secretRealmMode: 'skip' });
});

test('失败原因在首次读取、数据库已标记失败后的复查及原二维码到期后保持，不重新派发', async () => {
  const f = fixture(), userId = randomUUID();
  const original = await f.service().create(userId, randomUUID());
  Object.assign(f.queue.get(original.id)!, { status: 'failed', errorCode: 'worker_clock_skew', error: 'private connection failure' });
  const first = await f.service().getForUser(original.id, userId);
  assert.equal(first.status, 'failed');
  assert.deepEqual({ error: first.error, errorCode: first.errorCode }, loginFailure('worker_clock_skew'));
  assert.equal(f.records.get(original.id)?.status, 'failed');
  assert.deepEqual(await f.service().getForUser(original.id, userId), first);
  f.advance(120001);
  assert.deepEqual(await f.service().getForUser(original.id, userId), first);
  assert.equal(f.submissions.length, 1);
  await assert.rejects(f.service().getForUser(original.id, randomUUID()), { status: 404 });
});

test('失败会话过期或 Redis 不可用仍保留数据库失败结果，迟到正常状态不可复活', async () => {
  const f = fixture(), userId = randomUUID();
  const original = await f.service().create(userId, randomUUID());
  Object.assign(f.queue.get(original.id)!, { status: 'failed', errorCode: 'worker_clock_skew' });
  await f.service().getForUser(original.id, userId);
  const expected = { ...original, status: 'failed', ...loginFailure(undefined) };
  Object.assign(f.queue.get(original.id)!, { status: 'queued' });
  assert.deepEqual(await f.service().getForUser(original.id, userId), expected);
  f.queue.clear();
  f.advance(120001);
  assert.deepEqual(await f.service().getForUser(original.id, userId), expected);
  f.tasks.getForUser = async () => { throw new ApiError(503, 'private redis details'); };
  assert.deepEqual(await f.service().getForUser(original.id, userId), expected);
  assert.equal(f.submissions.length, 1);
});

test('抓号后游戏登录失败的扫码标记在重复查询中保持', async () => {
  const f = fixture(), userId = randomUUID();
  const original = await f.service().create(userId, randomUUID());
  Object.assign(f.queue.get(original.id)!, { status: 'failed', errorCode: 'login_failed', scanCaptured: true });
  for (let read = 0; read < 2; read++) {
    const result = await f.service().getForUser(original.id, userId);
    assert.equal(result.status, 'failed');
    assert.equal(result.scanCaptured, true);
    assert.equal(result.loginAuthorized, undefined);
  }
});
