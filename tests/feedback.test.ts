import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../src/server/app.js';
import { AuthService } from '../src/server/auth.js';
import { loadConfig } from '../src/server/config.js';
import { PgAuthStore } from '../src/server/database.js';
import { FEEDBACK_IMAGE_PREFIX } from '../src/shared/feedback.js';

const requireServer = createRequire(new URL('../src/server/package.json', import.meta.url));
const { PGlite } = requireServer('@electric-sql/pglite') as typeof import('../src/server/node_modules/@electric-sql/pglite/dist/index.js');
const { Pool } = requireServer('pg') as { Pool: { prototype: {
  connect(): Promise<unknown>; query(sql: string, values?: unknown[]): Promise<unknown>;
} } };
const jpeg = requireServer('jpeg-js') as typeof import('../src/server/node_modules/jpeg-js/index.js');

test('意见反馈从图文提交、隔离读取到管理员审核，使用本地数据库和真实接口', async t => {
  const db = new PGlite();
  const store = new PgAuthStore('postgresql://fixture:fixture@database.invalid/fixture');
  t.after(async () => { await store.close(); await db.close(); });
  t.mock.method(Pool.prototype, 'connect', async () => ({
    query: (sql: string) => db.exec(sql), release() {},
  }));
  t.mock.method(Pool.prototype, 'query', (sql: string, params: unknown[]) => db.query(sql, params));
  await store.initialize();
  const config = loadConfig({});
  const auth = new AuthService(config);
  const accounts = ['author', 'other', 'admin'].map(username => ({ id: randomUUID(), username, isAdmin: username === 'admin' }));
  for (const user of accounts) {
    await db.query(`INSERT INTO naruto_login.users (id, username, username_key, password, is_admin, is_invalid)
      VALUES ($1, $2, $2, 'fixture', $3, false)`, [user.id, user.username, user.isAdmin]);
  }
  t.mock.method(auth, 'getUser', async (token?: string) =>
    accounts.find(account => token === `test.${account.username}.fixture`) ?? null);
  const unused = async () => assert.fail('反馈操作不应读取游戏任务');
  const app = createApp(config, { auth, feedback: store, storage: { exists: unused, read: unused },
    events: { create: unused, getForUser: unused, getActive: unused, recordStatus: unused } });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); server.close(); await app.locals.closeHyrzMcp(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const request = (actor: string, path: string, body?: unknown, origin?: string) =>
    fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `naruto_session=test.${actor}.fixture`, ...(origin && { origin }) },
      body: JSON.stringify(body),
    });
  const bytes = jpeg.encode({ data: Buffer.alloc(64 * 64 * 4, 123), width: 64, height: 64 }).data;
  const picture = FEEDBACK_IMAGE_PREFIX + bytes.toString('base64');

  assert.equal((await request('guest', 'feedback')).status, 401);
  assert.equal((await request('guest', 'feedback', { content: '建议' })).status, 401);
  assert.equal((await request('author', 'feedback', { content: '建议' }, 'https://elsewhere.invalid')).status, 403);
  for (const value of [{}, { content: '   ' }, { content: 'x'.repeat(1001) }, { content: '建议', userId: accounts[1].id },
    { images: [picture, picture, picture, picture] }, { images: ['data:image/svg+xml,<svg/>'] },
    { images: [FEEDBACK_IMAGE_PREFIX + Buffer.from([255, 216, 255, 217]).toString('base64')] },
    { images: [FEEDBACK_IMAGE_PREFIX + 'A'.repeat(1_300_000)] }]) {
    assert.equal((await request('author', 'feedback', value)).status, 400);
  }
  const submission = await request('author', 'feedback', { content: '  优化手机布局  ', images: [picture, picture, picture] });
  assert.equal(submission.status, 201);
  const { id } = await submission.json();
  const image = `feedback/${id}/images/1`;
  const review = `admin/feedback/${id}/review`;
  assert.equal((await request('other', image)).status, 404);
  assert.equal((await request('author', image + '0')).status, 400);
  assert.equal((await request('guest', image)).status, 401);
  for (const actor of ['author', 'admin']) {
    const response = await request(actor, image);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.deepEqual(await (await request('other', `feedback?ownerId=${accounts[0].id}`)).json(), { items: [], hasMore: false });
  assert.equal((await request('author', 'admin/feedback')).status, 403);
  assert.equal((await request('author', review, { decision: 'accepted' })).status, 403);
  const pending = await (await request('admin', 'admin/feedback?status=pending')).json();
  assert.deepEqual(pending.items, [{ id, username: 'author', content: '优化手机布局', imageCount: 3,
    status: 'pending', createdAt: pending.items[0].createdAt, reviewedAt: null }]);
  assert.equal((await request('admin', review, { decision: 'other' })).status, 400);
  assert.equal((await request('admin', review, { decision: 'accepted' })).status, 200);
  assert.equal((await request('admin', review, { decision: 'rejected' })).status, 409);
  const accepted = (await (await request('author', 'feedback')).json()).items[0];
  assert.equal(accepted.status, 'accepted');
  assert.ok(Date.parse(accepted.reviewedAt));
  assert.equal((await (await request('admin', 'admin/feedback?status=pending')).json()).items.length, 0);

  const second = await (await request('author', 'feedback', { images: [picture] })).json();
  assert.equal((await request('admin', `admin/feedback/${second.id}/review`, { decision: 'rejected' })).status, 200);
  assert.equal((await (await request('author', 'feedback?status=rejected')).json()).items[0].id, second.id);
  for (let i = 0; i < 9; i++) assert.equal((await request('author', 'feedback', { content: '文字' })).status, 201);
  assert.equal((await (await request('author', 'feedback')).json()).hasMore, true);
  assert.equal((await (await request('author', 'feedback?page=2')).json()).items.length, 1);
});
