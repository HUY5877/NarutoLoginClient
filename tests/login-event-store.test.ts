import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import { PgAuthStore, type LoginEvent } from '../src/server/database.js';

interface Client {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  release(destroy?: boolean): void;
}
const { Pool } = createRequire(new URL('../src/server/package.json', import.meta.url))('pg') as {
  Pool: { prototype: { connect(): Promise<Client>; query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }> } };
};
const owner = '10000000-0000-4000-8000-000000000001';
const otherOwner = '10000000-0000-4000-8000-000000000002';
const start = Date.parse('2026-09-23T00:00:00.000Z');
const date = (offset = 0) => new Date(start + offset);

function candidate(sequence = 1, userId = owner, offset = 0): LoginEvent {
  return {
    id: `20000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    userId, requestId: `request-${sequence}`, status: 'queued', accessToken: 'ab'.repeat(32),
    createdAt: date(offset).toISOString(), expiresAt: date(offset + 120000).toISOString(),
    dispatchedAt: null, finishedAt: null,
    userOptions: { equipmentStamina: true, secretRealmMode: 'all' }, loginType: 'android_qq',
  };
}

type Row = Omit<LoginEvent, 'createdAt' | 'expiresAt' | 'dispatchedAt' | 'finishedAt' | 'userOptions'> & {
  createdAt: Date; expiresAt: Date; dispatchedAt: Date | null; finishedAt: Date | null;
  userOptions: unknown;
};
interface Operation { client: number; sql: string; values: unknown[] }

// Model PostgreSQL row locking, ownership filters and row results without opening a socket.
function fixture(t: TestContext) {
  const rows = new Map<string, Row>();
  const operations: Operation[] = [];
  const locks = new Map<string, Promise<void>>();
  const releases = new Map<number, () => void>();
  const owners = new Set([owner, otherOwner]);
  let connections = 0;

  const query = async (client: number, text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    operations.push({ client, sql, values });
    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      releases.get(client)?.(); releases.delete(client);
      return { rows: [] };
    }
    if (sql.startsWith('SELECT id FROM naruto_login.users')) {
      assert.match(sql, /WHERE id = \$1 FOR UPDATE$/);
      const userId = String(values[0]);
      if (!owners.has(userId)) return { rows: [] };
      const previous = locks.get(userId) ?? Promise.resolve();
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      locks.set(userId, pending);
      await previous;
      releases.set(client, release);
      return { rows: [{ id: userId }] };
    }
    if (sql.startsWith("UPDATE naruto_login.login_events SET status = 'expired'")) {
      assert.match(sql, /WHERE user_id = \$1 AND finished_at IS NULL AND expires_at <= \$2$/);
      for (const row of rows.values()) {
        if (row.userId === values[0] && row.finishedAt === null && row.expiresAt <= (values[1] as Date)) {
          row.status = 'expired'; row.finishedAt = values[1] as Date;
        }
      }
      return { rows: [] };
    }
    if (sql.startsWith('SELECT ') && sql.includes('FROM naruto_login.login_events')) {
      assert.match(sql, /user_options AS "userOptions"/);
      let matches: Row[];
      if (sql.includes('request_id = $2')) matches = [...rows.values()].filter(row => row.userId === values[0] && row.requestId === values[1]);
      else if (sql.includes('WHERE id = $1 AND user_id = $2')) matches = [...rows.values()].filter(row => row.id === values[0] && row.userId === values[1]);
      else if (sql.includes('ORDER BY created_at DESC, id DESC LIMIT $3')) {
        assert.match(sql, /WHERE user_id = \$1 AND created_at >= COALESCE\(\$2::timestamptz, '-infinity'::timestamptz\)/);
        const since = values[1] as Date | null;
        matches = [...rows.values()].filter(row => row.userId === values[0] && (!since || row.createdAt >= since))
          .sort((a, b) => +b.createdAt - +a.createdAt || b.id.localeCompare(a.id)).slice(0, Number(values[2]));
      }
      else if (sql.includes('ORDER BY created_at DESC, id DESC LIMIT 1')) {
        assert.match(sql, /WHERE user_id = \$1 ORDER BY created_at DESC, id DESC LIMIT 1$/);
        matches = [...rows.values()].filter(row => row.userId === values[0])
          .sort((a, b) => +b.createdAt - +a.createdAt || b.id.localeCompare(a.id)).slice(0, 1);
      }
      else {
        assert.match(sql, /WHERE user_id = \$1 AND finished_at IS NULL AND expires_at > \$2$/);
        matches = [...rows.values()].filter(row => row.userId === values[0] && row.finishedAt === null && row.expiresAt > (values[1] as Date));
      }
      return { rows: matches.map(row => ({ ...row })) };
    }
    if (sql.startsWith('INSERT INTO naruto_login.login_events')) {
      assert.ok(releases.has(client), 'the user row must remain locked through insertion');
      assert.match(sql, /finished_at, user_options, login_type\) VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10::jsonb, \$11\)/);
      const [id, userId, requestId, status, accessToken, createdAt, expiresAt, dispatchedAt, finishedAt, optionsJson, loginType] = values as
        [string, string, string, LoginEvent['status'], string, Date, Date, Date | null, Date | null, string, LoginEvent['loginType']];
      if ([...rows.values()].some(row => row.userId === userId && (row.requestId === requestId || row.finishedAt === null && finishedAt === null))) {
        throw new Error('unique constraint violation');
      }
      const row: Row = { id, userId, requestId, status, accessToken, createdAt, expiresAt, dispatchedAt, finishedAt,
        userOptions: JSON.parse(optionsJson), loginType };
      rows.set(id, row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE naruto_login.login_events SET dispatched_at')) {
      assert.match(sql, /SET dispatched_at = COALESCE\(dispatched_at, \$3\) WHERE id = \$1 AND user_id = \$2$/);
      const row = rows.get(String(values[0]));
      if (row && row.userId === values[1]) row.dispatchedAt ??= values[2] as Date;
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE naruto_login.login_events SET status = CASE')) {
      assert.match(sql, /WHERE id = \$1 AND user_id = \$2 AND \(finished_at IS NULL/);
      assert.match(sql, /status NOT IN \('qr_ready', 'failed', 'expired'\)/);
      assert.match(sql, /OR \$3 IN \('failed', 'expired'\)/);
      assert.match(sql, /expires_at = GREATEST\(expires_at, COALESCE\(\$5::timestamptz, expires_at\)\)/);
      const row = rows.get(String(values[0]));
      const status = values[2] as LoginEvent['status'];
      const at = values[3] as Date;
      const lease = values[4] ? new Date(String(values[4])) : null;
      if (row && row.userId === values[1] && (row.finishedAt === null || row.status === 'expired' && lease && lease > at) &&
        (row.expiresAt <= at || !['qr_ready', 'failed', 'expired'].includes(row.status) || ['failed', 'expired'].includes(status) || lease && lease > row.expiresAt)) {
        if (lease && lease > row.expiresAt) row.expiresAt = lease;
        row.status = row.expiresAt <= at ? 'expired' : status;
        row.finishedAt = row.expiresAt <= at || ['failed', 'expired'].includes(status) ? at : null;
      }
      return { rows: [] };
    }
    return { rows: [] };
  };

  t.mock.method(Pool.prototype, 'connect', async () => {
    const client = ++connections;
    return {
      query: (sql: string, values?: unknown[]) => query(client, sql, values),
      release() { assert.equal(releases.has(client), false, 'transaction must release its row lock before returning the connection'); },
    };
  });
  t.mock.method(Pool.prototype, 'query', (sql: string, values?: unknown[]) => query(0, sql, values));
  const store = new PgAuthStore('postgresql://fixture:fixture@127.0.0.1:5432/fixture');
  t.after(() => store.close());
  return { store, rows, operations };
}

test('事件表保留请求幂等约束和每账号唯一有效事件约束，初始化只执行一次', async t => {
  const { store, operations } = fixture(t);
  await Promise.all([store.initialize(), store.initialize(), store.initialize()]);
  await store.getActive(owner, date());
  const setup = operations.filter(operation => operation.sql.includes('CREATE TABLE IF NOT EXISTS naruto_login.login_events'));
  assert.equal(setup.length, 1);
  assert.match(setup[0].sql, /UNIQUE \(user_id, request_id\)/);
  assert.match(setup[0].sql, /CREATE UNIQUE INDEX IF NOT EXISTS \S+ ON naruto_login.login_events \(user_id\) WHERE finished_at IS NULL/);
  assert.match(setup[0].sql, /user_id uuid NOT NULL REFERENCES naruto_login.users\(id\) ON DELETE CASCADE/);
  assert.match(setup[0].sql, /user_options jsonb NOT NULL DEFAULT '\{\}'::jsonb, CONSTRAINT/);
  assert.match(setup[0].sql, /ALTER TABLE naruto_login.login_events ADD COLUMN IF NOT EXISTS user_options jsonb NOT NULL DEFAULT '\{\}'::jsonb;/);
  assert.doesNotMatch(setup[0].sql, /DROP |TRUNCATE /);
});

test('个人历史按时间和编号倒序读取最近二十条，保留已有的恢复时间范围', async t => {
  const { store, operations } = fixture(t);
  const owned = [];
  for (let index = 0; index < 22; index++) {
    const row = candidate(index + 1, owner, Math.floor(index / 2));
    await store.reserve({ ...row, status: 'failed', finishedAt: row.createdAt }, date());
    owned.push(row.id);
  }
  const foreign = candidate(99, otherOwner, 999);
  await store.reserve(foreign, date());
  const readsStart = operations.length;
  assert.deepEqual((await store.getRecentForUser(owner, null, 20)).map(row => row.id), owned.reverse().slice(0, 20));
  assert.deepEqual((await store.getRecentForUser(owner, date(10))).map(row => row.id), owned.slice(0, 2));
  assert.deepEqual((await store.getRecentForUser(otherOwner, null, 20)).map(row => row.id), [foreign.id]);
  assert.ok(operations.slice(readsStart).every(op => op.sql.startsWith('SELECT ')));
});

test('附加参数以 JSONB 参数化保存，新建服务实例仍能恢复原选择', async t => {
  const { store, rows, operations } = fixture(t);
  const submission = { ...candidate(), userOptions: { mainTask: 'arena_weekly' as const,
    equipmentStamina: false, secretRealmMode: 'once' as const } };
  const saved = await store.reserve(submission, date());
  assert.deepEqual(saved.userOptions, submission.userOptions);
  assert.deepEqual(rows.get(saved.id)?.userOptions, submission.userOptions);
  const insert = operations.find(operation => operation.sql.startsWith('INSERT INTO naruto_login.login_events'))!;
  assert.equal(insert.values[9], JSON.stringify(submission.userOptions));
  assert.doesNotMatch(insert.sql, /mainTask|main_task|equipmentStamina|secretRealmMode|secretRealmOnce|secret_realm_mode/);

  const restored = new PgAuthStore('postgresql://fixture:fixture@127.0.0.1:5432/fixture');
  try {
    assert.deepEqual(await restored.getEvent(saved.id, owner), saved);
    assert.deepEqual(await restored.getActive(owner, date(1)), saved);
    assert.deepEqual(await restored.getLatestForUser(owner), saved);
  } finally { await restored.close(); }
});

test('渠道参数化存储且重复申请保持原渠道，历史缺失值默认安卓 QQ', async t => {
  const { store, rows, operations } = fixture(t);
  const first = await store.reserve({ ...candidate(), loginType: 'ios_wechat' }, date());
  assert.equal(first.loginType, 'ios_wechat');
  const insert = operations.find(operation => operation.sql.startsWith('INSERT INTO naruto_login.login_events'))!;
  assert.equal(insert.values[10], 'ios_wechat');
  assert.equal((await store.reserve({ ...candidate(2), loginType: 'ios_qq' }, date(1))).loginType, 'ios_wechat');
  delete rows.get(first.id)!.loginType;
  assert.equal((await store.getEvent(first.id, owner))?.loginType, 'android_qq');
});

test('重复请求和已有有效任务保留首次选择，后续请求不能覆盖附加参数', async t => {
  const { store, rows, operations } = fixture(t);
  const saved = await store.reserve({ ...candidate(), userOptions: { equipmentStamina: false, secretRealmMode: 'once' } }, date());
  const repeated = await store.reserve({ ...candidate(2), requestId: saved.requestId }, date(1));
  const active = await store.reserve(candidate(3), date(2));
  for (const event of [repeated, active]) {
    assert.equal(event.id, saved.id);
    assert.deepEqual(event.userOptions, { equipmentStamina: false, secretRealmMode: 'once' });
  }
  const expired = await store.reserve({ ...candidate(4, owner, 120000), requestId: saved.requestId }, date(120000));
  assert.equal(expired.status, 'expired');
  assert.deepEqual(expired.userOptions, { equipmentStamina: false, secretRealmMode: 'once' });
  assert.deepEqual(rows.get(saved.id)?.userOptions, { equipmentStamina: false, secretRealmMode: 'once' });
  assert.equal(operations.filter(operation => operation.sql.startsWith('INSERT INTO naruto_login.login_events')).length, 1);
});

test('旧记录的空 JSON 对象保持装备体力开启和秘境全部刷取，不改变已存储内容', async t => {
  const { store, rows } = fixture(t);
  const saved = await store.reserve(candidate(), date());
  rows.get(saved.id)!.userOptions = {};
  for (const event of [
    await store.getEvent(saved.id, owner), await store.getActive(owner, date(1)),
    await store.getLatestForUser(owner), await store.reserve(candidate(2), date(2)),
  ]) assert.deepEqual(event?.userOptions, { equipmentStamina: true, secretRealmMode: 'all' });
  assert.deepEqual(rows.get(saved.id)?.userOptions, {});
});

test('旧记录仅有装备体力字段时补秘境全部刷取，显式关闭装备体力保持不变', async t => {
  const { store, rows } = fixture(t);
  const saved = await store.reserve(candidate(), date());
  for (const equipmentStamina of [true, false]) {
    const legacy = { equipmentStamina };
    rows.get(saved.id)!.userOptions = legacy;
    for (const restored of [await store.getEvent(saved.id, owner), await store.getActive(owner, date(1)),
      await store.getLatestForUser(owner), await store.reserve(candidate(2), date(2))]) {
      assert.deepEqual(restored?.userOptions, { equipmentStamina, secretRealmMode: 'all' });
    }
    assert.deepEqual(rows.get(saved.id)?.userOptions, legacy);
  }
});

test('旧记录的秘境布尔选项归一化为模式，新记录不刷秘境以原 JSON 持久保存', async t => {
  const { store, rows } = fixture(t);
  const saved = await store.reserve({ ...candidate(), userOptions: { equipmentStamina: false, secretRealmMode: 'skip' } }, date());
  assert.deepEqual((await store.getEvent(saved.id, owner))?.userOptions, { equipmentStamina: false, secretRealmMode: 'skip' });
  for (const secretRealmOnce of [true, false]) {
    const legacy = { equipmentStamina: false, secretRealmOnce };
    rows.get(saved.id)!.userOptions = legacy;
    assert.deepEqual((await store.getEvent(saved.id, owner))?.userOptions,
      { equipmentStamina: false, secretRealmMode: secretRealmOnce ? 'once' : 'all' });
    assert.deepEqual(rows.get(saved.id)?.userOptions, legacy);
  }
});

test('非法的数据库附加参数拒绝读取，不静默恢复为默认选择', async t => {
  const { store, rows } = fixture(t);
  const saved = await store.reserve(candidate(), date());
  for (const invalid of [null, false, [], 'invalid', { equipmentStamina: 'false' }, { unexpected: true },
    { secretRealmOnce: 'true' }, { secretRealmOnce: 1 }, { secretRealmOnce: null },
    { secretRealmOnce: [] }, { secretRealmMode: 'once', unexpected: false },
    { secretRealmMode: 'invalid' }, { secretRealmMode: true }, { secretRealmMode: null },
    { secretRealmMode: 'skip', secretRealmOnce: false }, { secretRealmMode: 'once', secretRealmOnce: false },
    ...[null, '', 'arena', true, 1, [], {}].map(mainTask => ({ mainTask }))]) {
    rows.get(saved.id)!.userOptions = invalid;
    await assert.rejects(store.getEvent(saved.id, owner), /Stored login event user options are invalid/);
  }
});

test('同账号的八个并发预留在用户行锁后只创建一条事件，返回同一任务和凭据', async t => {
  const { store, rows, operations } = fixture(t);
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => store.reserve(candidate(index + 1), date())));
  assert.equal(rows.size, 1);
  assert.equal(new Set(results.map(result => result.id)).size, 1);
  for (const result of results) assert.deepEqual(result, results[0]);
  const reserveConnections = operations.filter(operation => operation.sql.includes('FROM naruto_login.users')).map(operation => operation.client);
  assert.equal(reserveConnections.length, 8);
  for (const client of reserveConnections) {
    const steps = operations.filter(operation => operation.client === client);
    assert.equal(steps[0].sql, 'BEGIN');
    assert.match(steps[1].sql, /FOR UPDATE$/);
    assert.match(steps[2].sql, /^UPDATE naruto_login.login_events/);
    assert.match(steps[3].sql, /request_id = \$2$/);
    assert.match(steps[4].sql, /finished_at IS NULL AND expires_at > \$2$/);
    assert.equal(steps.at(-1)?.sql, 'COMMIT');
  }
  const insert = operations.find(operation => operation.sql.startsWith('INSERT INTO naruto_login.login_events'))!;
  assert.ok(!insert.sql.includes(candidate().accessToken));
  assert.equal(insert.values[4], candidate().accessToken);
});

test('过期请求编号始终返回原事件，优先级高于新的有效事件，不重新插入任务', async t => {
  const { store, rows } = fixture(t);
  const first = await store.reserve(candidate(), date());
  const retry = { ...candidate(2, owner, 120000), requestId: first.requestId };
  const expired = await store.reserve(retry, date(120000));
  assert.equal(rows.size, 1);
  assert.equal(expired.id, first.id);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.expiresAt, first.expiresAt);
  assert.equal(expired.finishedAt, date(120000).toISOString());
  const next = await store.reserve(candidate(3, owner, 120000), date(120000));
  assert.notEqual(next.id, first.id);
  assert.equal(rows.size, 2);
  assert.deepEqual(await store.reserve(retry, date(120001)), expired);
  assert.equal((await store.getActive(owner, date(120001)))?.id, next.id);
});

test('同一请求编号可用于不同账号，事件和恢复查询始终按账号隔离', async t => {
  const { store, rows } = fixture(t);
  const first = await store.reserve(candidate(), date());
  const second = await store.reserve({ ...candidate(2, otherOwner), requestId: first.requestId }, date());
  assert.equal(rows.size, 2);
  assert.equal((await store.getActive(owner, date()))?.id, first.id);
  assert.equal((await store.getActive(otherOwner, date()))?.id, second.id);
  assert.equal(await store.getEvent(first.id, otherOwner), null);
  assert.deepEqual(await store.getEvent(first.id, owner), first);
  assert.equal(await store.getActive(owner, date(120000)), null);
  const expired = await store.getEvent(first.id, owner);
  assert.equal(expired?.status, 'expired');
  assert.equal(expired?.createdAt, first.createdAt);
  assert.equal(expired?.expiresAt, first.expiresAt);
});

test('分发时间仅记录第一次成功投递，更新必须匹配事件所属账号', async t => {
  const { store } = fixture(t);
  const first = await store.reserve(candidate(), date());
  await store.markDispatched(first.id, otherOwner, date(1));
  assert.equal((await store.getEvent(first.id, owner))?.dispatchedAt, null);
  await store.markDispatched(first.id, owner, date(2));
  await store.markDispatched(first.id, owner, date(3));
  const dispatched = await store.getEvent(first.id, owner);
  assert.equal(dispatched?.dispatchedAt, date(2).toISOString());
  assert.equal(dispatched?.expiresAt, first.expiresAt);
});

test('就绪事件不能回退到排队或准备状态，到期标记结束后不能复活', async t => {
  const { store } = fixture(t);
  const first = await store.reserve(candidate(), date());
  await store.updateStatus(first.id, owner, 'qr_ready', date(100));
  await store.updateStatus(first.id, owner, 'queued', date(200));
  await store.updateStatus(first.id, owner, 'preparing_qr', date(300));
  await store.updateStatus(first.id, otherOwner, 'expired', date(400));
  const ready = await store.getEvent(first.id, owner);
  assert.equal(ready?.status, 'qr_ready');
  assert.equal(ready?.finishedAt, null);
  assert.equal((await store.reserve(candidate(2), date(500))).id, first.id);
  await store.updateStatus(first.id, owner, 'queued', date(120000));
  await store.updateStatus(first.id, owner, 'qr_ready', date(120001));
  const expired = await store.getEvent(first.id, owner);
  assert.equal(expired?.status, 'expired');
  assert.equal(expired?.finishedAt, date(120000).toISOString());
  assert.equal(expired?.expiresAt, first.expiresAt);
});

test('已领取实例的有效租期可同步超过原排队期限，刷新不会再延长，失败记录不能复活', async t => {
  const { store } = fixture(t);
  const first = await store.reserve(candidate(), date());
  await store.getActive(owner, date(120001));
  await store.updateStatus(first.id, owner, 'qr_ready', date(120002), date(660000).toISOString());
  assert.equal((await store.getActive(owner, date(130000)))?.id, first.id);
  assert.equal((await store.reserve(candidate(2), date(130000))).id, first.id);
  await store.updateStatus(first.id, owner, 'qr_ready', date(140000), date(660000).toISOString());
  assert.equal((await store.getEvent(first.id, owner))?.expiresAt, date(660000).toISOString());
  await store.updateStatus(first.id, owner, 'failed', date(150000));
  await store.updateStatus(first.id, owner, 'qr_ready', date(160000), date(670000).toISOString());
  assert.equal((await store.getEvent(first.id, owner))?.status, 'failed');
});

test('就绪事件收到工作进程失败状态后结束，释放有效事件唯一约束以便立即重试', async t => {
  const { store } = fixture(t);
  const first = await store.reserve(candidate(), date());
  await store.updateStatus(first.id, owner, 'qr_ready', date(100));
  await store.updateStatus(first.id, owner, 'failed', date(200));
  const failed = await store.getEvent(first.id, owner);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.finishedAt, date(200).toISOString());
  assert.equal(failed?.expiresAt, first.expiresAt);
  assert.equal(await store.getActive(owner, date(300)), null);
  for (const status of ['queued', 'preparing_qr', 'qr_ready'] as const) {
    await store.updateStatus(first.id, owner, status, date(400));
    assert.deepEqual(await store.getEvent(first.id, owner), failed);
  }
  const replacement = await store.reserve(candidate(2), date(500));
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.status, 'queued');
  assert.equal((await store.getActive(owner, date(600)))?.id, replacement.id);
});

test('失败事件记录结束时间且不被迟到响应复活，新请求可创建新事件', async t => {
  const { store } = fixture(t);
  const first = await store.reserve(candidate(), date());
  await store.updateStatus(first.id, owner, 'failed', date(100));
  await store.updateStatus(first.id, owner, 'queued', date(200));
  await store.updateStatus(first.id, owner, 'qr_ready', date(300));
  const failed = await store.getEvent(first.id, owner);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.finishedAt, date(100).toISOString());
  assert.equal(failed?.expiresAt, first.expiresAt);
  assert.notEqual((await store.reserve(candidate(2), date(400))).id, first.id);
  assert.equal((await store.reserve(candidate(), date(500))).id, first.id);
});

test('不存在的账号无法预留事件，事务回滚且没有创建孤立记录', async t => {
  const { store, rows, operations } = fixture(t);
  await assert.rejects(store.reserve(candidate(1, '10000000-0000-4000-8000-000000000003'), date()), /account does not exist/);
  assert.equal(rows.size, 0);
  assert.equal(operations.at(-1)?.sql, 'ROLLBACK');
});

test('最近任务查询包含已过期记录且按账号与创建顺序隔离，不改变记录或重新分发', async t => {
  const { store, operations } = fixture(t);
  const first = await store.reserve(candidate(), date());
  const other = await store.reserve(candidate(2, otherOwner), date());
  const latest = await store.reserve(candidate(3, owner, 120000), date(120000));
  await store.updateStatus(latest.id, owner, 'expired', date(240000));
  const before = operations.length;
  assert.equal((await store.getLatestForUser(owner))?.id, latest.id);
  assert.equal((await store.getLatestForUser(owner))?.status, 'expired');
  assert.equal((await store.getLatestForUser(otherOwner))?.id, other.id);
  assert.equal(await store.getLatestForUser('missing-user'), null);
  assert.notEqual(first.id, latest.id);
  for (const operation of operations.slice(before)) assert.match(operation.sql, /^SELECT .*WHERE user_id = \$1 ORDER BY created_at DESC, id DESC LIMIT 1$/);
});

test('共享存储初始化失败后可重试，不缓存失败 Promise', async t => {
  let attempts = 0;
  const released: boolean[] = [];
  t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql: string) {
      if (sql.includes('CREATE TABLE') && ++attempts === 1) throw new Error('temporary setup failure');
      return { rows: [] };
    },
    release(destroy?: boolean) { released.push(Boolean(destroy)); },
  }));
  const store = new PgAuthStore('postgresql://fixture:fixture@127.0.0.1:5432/fixture');
  try {
    await assert.rejects(store.initialize(), /temporary setup failure/);
    await Promise.all([store.initialize(), store.initialize()]);
    await store.initialize();
    assert.equal(attempts, 2);
    assert.deepEqual(released, [true, false]);
  } finally { await store.close(); }
});
