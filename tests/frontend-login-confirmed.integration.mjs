// Focused browser checks. All APIs are mocked and Vite never loads project .env files.
// Provide existing PLAYWRIGHT_MODULE and PLAYWRIGHT_CHROMIUM_EXECUTABLE when not installed locally.
import assert from 'node:assert/strict';
import { closeDrawer, expectLockedOptions, openDrawer, taskDrawer } from './fixtures/task-workspace.mjs';
import { existsSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/frontend');
const require = createRequire(path.join(root, 'package.json'));
let chromium;
let skip = '';
try {
  const entry = process.env.PLAYWRIGHT_MODULE || require.resolve('playwright');
  ({ chromium } = await import(entry.startsWith('file:') ? entry : pathToFileURL(path.resolve(entry)).href));
  if (!existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || chromium.executablePath())) throw new Error();
} catch { skip = 'Set PLAYWRIGHT_MODULE and PLAYWRIGHT_CHROMIUM_EXECUTABLE to existing browser dependencies.'; }

const taskId = '11111111-1111-4111-8111-111111111111';
const oldId = '22222222-2222-4222-8222-222222222222';
const qrDialog = page => page.getByRole('dialog', { name: '扫码授权登录', exact: true });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7nwAAAAASUVORK5CYII=', 'base64');
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function until(check) {
  const limit = Date.now() + 5_000;
  while (!check()) { assert.ok(Date.now() < limit, 'mock request did not arrive'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('QR authorization confirmation and queue expiry', { skip: skip || false, timeout: 120_000 }, async t => {
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(require.resolve('@vitejs/plugin-react')).href);
  const { default: tailwindcss } = await import(pathToFileURL(require.resolve('@tailwindcss/vite')).href);
  const envDir = await mkdtemp(path.join(os.tmpdir(), 'naruto-confirmed-empty-env-'));
  const server = await createServer({ configFile: false, root, envDir, plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': root } }, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  let browser;
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
    async function fixture({ old = false, sessionStatus = 'qr_ready', runStatus = 'waiting_scan', dailyStarted = false, secretRealmCompleted = false, secretRealmMode = 'all', mobile = false } = {}) {
      const context = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
      const page = await context.newPage();
      page.setDefaultTimeout(6_000);
      const time = new Date().toISOString();
      const session = { id: taskId, status: sessionStatus, createdAt: time, expiresAt: new Date(Date.now() + 60_000).toISOString(),
        simulation: true, showGetButton: false,
        userOptions: { equipmentStamina: true, secretRealmMode } };
      const state = { status: runStatus, detailStatus: sessionStatus, detailHttpStatus: 200,
        startedAt: dailyStarted ? time : null, secretRealmCompletedAt: secretRealmCompleted ? time : undefined, errorCode: undefined,
        calls: [], errors: [], logs: [], oldRequested: false, oldGate: deferred() };
      page.on('pageerror', error => state.errors.push(error.message));
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        state.calls.push(url.pathname);
        let body;
        if (url.pathname === '/api/health') body = { ok: true, environment: 'development' };
        else if (url.pathname === '/api/achievements') body = { totalRequests: 0 };
        else if (url.pathname === '/api/task-runs/history' && route.request().method() === 'GET') body = { items: [] };
        else if (url.pathname === '/api/auth/me') body = { user: { id: 'confirmed-user', username: '授权测试', isAdmin: false } };
        else if (url.pathname === '/api/login-sessions/active') body = { session, showGetButton: false };
        else if (url.pathname === `/api/login-sessions/${taskId}`) {
          return route.fulfill({ status: state.detailHttpStatus,
            json: { ...session, status: state.detailStatus, showGetButton: state.detailStatus === 'expired' } });
        }
        else if (url.pathname === `/api/login-sessions/${taskId}/qr`) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
        else if (url.pathname === '/api/task-runs/latest') body = {
          task: old ? { ...session, id: oldId } : dailyStarted ? session : null,
          run: old || dailyStarted ? { taskId: old ? oldId : taskId, status: old ? 'finishing_login' : state.status,
            updatedAt: time, startedAt: state.startedAt, finishedAt: null,
            ...(old ? { authorizedAt: time } : {}),
            ...(state.secretRealmCompletedAt ? { secretRealmCompletedAt: state.secretRealmCompletedAt } : {}),
            ...(state.errorCode ? { errorCode: state.errorCode } : {}) } : null,
        };
        else if (url.pathname.endsWith('/events')) {
          const id = url.pathname.split('/')[3];
          if (id === oldId) { state.oldRequested = true; await state.oldGate.promise; }
          const status = id === oldId ? 'finishing_login' : state.status;
          const after = url.searchParams.get('after') || '0-0';
          const logs = state.logs.filter(log => Number(log.id.split('-')[0]) > Number(after.split('-')[0]));
          body = { task: { ...session, id }, run: status ? { taskId: id, status, updatedAt: time, startedAt: state.startedAt, finishedAt: null,
            ...(state.secretRealmCompletedAt ? { secretRealmCompletedAt: state.secretRealmCompletedAt } : {}),
            ...(state.errorCode ? { errorCode: state.errorCode } : {}),
            ...(status === 'finishing_login' ? { authorizedAt: time } : {}) } : null,
          logs, nextCursor: state.logs.at(-1)?.id || after, hasMore: false, truncated: false };
        } else { state.errors.push(`Unexpected API ${url.pathname}`); return route.fulfill({ status: 404, json: {} }); }
        return route.fulfill({ status: 200, json: body }).catch(() => {});
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.getByRole('tablist', { name: '主任务' }).waitFor();
      return { context, page, state, async close() { state.oldGate.resolve(); await context.close(); assert.deepEqual(state.errors, []); } };
    }

    for (const source of ['clock', 'api-expired', 'http-410']) {
      await t.test(`unclaimed task expiry from ${source} shows capacity message and allows retry`, async () => {
        const f = await fixture({ sessionStatus: 'queued', runStatus: null });
        try {
          await f.page.getByRole('button', { name: '获取授权二维码', exact: true }).click();
          const dialog = qrDialog(f.page);
          await dialog.getByText('申请已收到，正在排队', { exact: true }).waitFor();
          assert.equal(await dialog.getByRole('button', { name: '进入任务台', exact: true }).count(), 0);
          if (source === 'clock') await f.page.evaluate(() => { const now = Date.now; Date.now = () => now() + 120_000; });
          else if (source === 'api-expired') f.state.detailStatus = 'expired';
          else f.state.detailHttpStatus = 410;
          await dialog.getByText('服务器可用实例紧张，请稍后再试。', { exact: true }).waitFor();
          await dialog.getByRole('button', { name: '关闭', exact: true }).click();
          const qrStage = (await openDrawer(f.page)).getByLabel('任务执行进度', { exact: true }).locator('[data-stage="qr"][data-state="failed"]');
          assert.match(await qrStage.innerText(), /服务器可用实例紧张，请稍后再试/);
          await closeDrawer(f.page);
          assert.equal(await f.page.getByText('二维码已过期', { exact: true }).count(), 0);
          assert.equal(await f.page.getByLabel(/^剩余 \d+ 秒$/).count(), 0);
          assert.equal(await f.page.getByRole('button', { name: '再次运行', exact: true }).isEnabled(), true);
        } finally { await f.close(); }
      });
    }

    for (const sessionStatus of ['queued', 'preparing_qr', 'qr_ready']) {
      await t.test(`claimed ${sessionStatus} session does not report capacity pressure at expiry`, async () => {
        const f = await fixture({ sessionStatus, runStatus: sessionStatus === 'queued' ? 'starting_emulator' : null });
        try {
          await f.page.getByRole('button', { name: '获取授权二维码', exact: true }).click();
          if (sessionStatus === 'qr_ready') await f.page.locator('img[src^="blob:"]').waitFor();
          await f.page.getByLabel(/^剩余 \d+ 秒$/).waitFor();
          await until(() => f.state.calls.includes(`/api/task-runs/${taskId}/events`));
          await f.page.evaluate(() => { const now = Date.now; Date.now = () => now() + 120_000; });
          await qrDialog(f.page).getByText('等待登录超时', { exact: true }).waitFor();
          await f.page.keyboard.press('Escape');
          await f.page.locator('.task-result').getByRole('heading', { name: '等待登录超时', exact: true }).waitFor();
          assert.doesNotMatch(await f.page.locator('body').innerText(), /实例紧张|排队超时/);
        } finally { await f.close(); }
      });
    }

    await t.test('matching authorization hides the real QR and countdown before the original expiry', async () => {
      const f = await fixture();
      try {
        await f.page.getByRole('button', { name: '获取授权二维码', exact: true }).click();
        const image = f.page.locator('img[src^="blob:"]');
        const countdown = f.page.getByLabel(/^剩余 \d+ 秒$/);
        await image.waitFor();
        await countdown.waitFor();
        assert.match(await image.getAttribute('alt'), /手机QQ扫码授权/);
        assert.doesNotMatch(await f.page.locator('body').innerText(), /模拟二维码|模拟登录演示|不能授权或登录真实账号/);
        f.state.status = 'finishing_login';
        const dialog = qrDialog(f.page);
        await dialog.getByText('扫码成功 · 授权已接收', { exact: true }).waitFor();
        assert.equal(await dialog.getAttribute('data-success'), 'true');
        await dialog.getByText('正在进入游戏', { exact: true }).waitFor();
        assert.equal(await image.count(), 0);
        assert.equal(await countdown.count(), 0);
        await dialog.getByRole('button', { name: '进入任务台', exact: true }).click();
        const before = f.state.calls.filter(value => value.startsWith('/api/login-sessions')).length;
        await f.page.evaluate(() => { const now = Date.now; Date.now = () => now() + 120_000; });
        await f.page.waitForTimeout(1_100); // Exercise the existing once-per-second expiry effect.
        assert.equal(await f.page.locator('.login-card').getByText('正在进入游戏', { exact: true }).first().isVisible(), true);
        assert.equal(await f.page.getByText('二维码已过期', { exact: true }).count(), 0);
        assert.equal(await countdown.count(), 0);
        assert.equal(f.state.calls.filter(value => value.startsWith('/api/login-sessions')).length, before);
      } finally { await f.close(); }
    });

    await t.test('first secret realm completion survives the daily time limit and page reload, then full completion wins', async () => {
      const f = await fixture({ runStatus: 'running_daily', dailyStarted: true, secretRealmCompleted: true });
      try {
        await expectLockedOptions(f.page, '消耗全部扫荡卷');
        await openDrawer(f.page);
        await f.page.getByLabel('任务整体状态', { exact: true }).filter({ hasText: /^日常任务已初步完成$/ }).waitFor();
        await taskDrawer(f.page).getByText('日常任务已初步完成，还在扫荡未用完的秘境扫荡券。', { exact: true }).last().waitFor();
        assert.equal(await f.page.getByLabel('任务执行进度', { exact: true }).locator('[data-stage="script"]').getAttribute('data-state'), 'active');
        const polls = f.state.calls.filter(value => value === `/api/task-runs/${taskId}/events`).length;
        await until(() => f.state.calls.filter(value => value === `/api/task-runs/${taskId}/events`).length > polls);
        f.state.status = 'failed'; f.state.errorCode = 'daily_timeout';
        const stopped = '日常任务已完成；已达到执行时限，剩余秘境扫荡已停止。';
        await taskDrawer(f.page).getByText(stopped, { exact: true }).last().waitFor();
        assert.equal(await f.page.getByLabel('任务整体状态', { exact: true }).innerText(), '任务已完成');
        assert.equal(await f.page.getByLabel('任务执行进度', { exact: true }).locator('[data-stage="script"]').getAttribute('data-state'), 'completed');
        assert.equal(await f.page.getByLabel('任务失败原因', { exact: true }).count(), 0);
        await f.page.reload({ waitUntil: 'domcontentloaded' });
        await openDrawer(f.page);
        await taskDrawer(f.page).getByText(stopped, { exact: true }).last().waitFor();
        assert.equal(await f.page.getByLabel('任务整体状态', { exact: true }).innerText(), '任务已完成');
        // 完整完成使用新快照恢复，不能被已保留的初步完成标记降级。
        f.state.status = 'completed'; f.state.errorCode = undefined;
        await f.page.reload({ waitUntil: 'domcontentloaded' });
        await openDrawer(f.page);
        await f.page.getByLabel('任务整体状态', { exact: true }).filter({ hasText: /^待开始$/ }).waitFor();
        assert.equal(await taskDrawer(f.page).getByText('日常任务已初步完成', { exact: true }).count(), 0);
      } finally { await f.close(); }
    });

    await t.test('daily time limit without any secret realm completion keeps its failure', async () => {
      const f = await fixture({ runStatus: 'running_daily', dailyStarted: true });
      try {
        await openDrawer(f.page);
        await f.page.getByLabel('任务整体状态', { exact: true }).filter({ hasText: /^脚本执行中$/ }).waitFor();
        f.state.status = 'failed'; f.state.errorCode = 'daily_timeout';
        await f.page.getByLabel('任务整体状态', { exact: true }).filter({ hasText: /^脚本执行失败$/ }).waitFor();
        await f.page.getByLabel('任务失败原因', { exact: true }).waitFor();
        assert.equal(await f.page.getByText('日常任务已初步完成', { exact: true }).count(), 0);
      } finally { await f.close(); }
    });

    await t.test('confirmed daily completion stays successful after a later failure or interruption and retains error logs', async () => {
      for (const status of ['failed', 'interrupted']) {
        const f = await fixture({ runStatus: 'running_daily', dailyStarted: true, secretRealmCompleted: true });
        try {
          await expectLockedOptions(f.page, '消耗全部扫荡卷');
          const drawer = await openDrawer(f.page);
          const details = drawer.locator('[data-slot="card"]').filter({ has: f.page.getByRole('heading', { name: '任务执行记录', exact: true }) });
          const summary = f.page.getByLabel('任务整体状态', { exact: true });
          await summary.filter({ hasText: /^日常任务已初步完成$/ }).waitFor();
          f.state.logs.push({ id: '1-0', time: new Date().toISOString(), level: 'INFO', message: '秘境探险首次完成。' });
          await details.getByRole('button', { name: '展开记录', exact: true }).click();
          const log = details.getByRole('log', { name: '任务执行日志', exact: true });
          await log.getByText('秘境探险首次完成。', { exact: true }).waitFor();
          const error = `后续秘境扫荡已${status === 'failed' ? '失败' : '中断'}，原始异常记录保留。`;
          f.state.logs.push({ id: '2-0', time: new Date().toISOString(), level: 'ERROR', message: error });
          f.state.status = status;
          f.state.errorCode = status === 'failed' ? 'daily_failed' : undefined;
          await summary.filter({ hasText: /^任务已完成$/ }).waitFor();
          assert.equal(await summary.getAttribute('data-variant'), 'outline');
          assert.equal(await f.page.getByLabel('任务执行进度', { exact: true }).locator('[data-stage="script"]').getAttribute('data-state'), 'completed');
          const recordBadge = details.locator('[data-slot="badge"]').filter({ hasText: /^任务已完成$/ });
          await recordBadge.waitFor();
          assert.equal(await recordBadge.getAttribute('data-variant'), 'secondary');
          assert.equal(await details.getByLabel('任务失败原因', { exact: true }).count(), 0);
          await details.getByText(/^日常任务已完成；后续秘境扫荡已停止/).waitFor();
          await log.getByText(error, { exact: true }).waitFor();
          assert.equal(await log.getByText('错误', { exact: true }).count(), 1);
          await closeDrawer(f.page);
          await f.page.getByRole('button', { name: '修改配置', exact: true }).click();
          assert.equal(await f.page.getByRole('button', { name: '秘境探险', exact: true }).isEnabled(), true);
          await f.page.reload({ waitUntil: 'domcontentloaded' });
          await openDrawer(f.page);
          await summary.filter({ hasText: /^任务已完成$/ }).waitFor();
          await details.getByRole('button', { name: '展开记录', exact: true }).click();
          await details.getByRole('log', { name: '任务执行日志', exact: true }).getByText(error, { exact: true }).waitFor();
          assert.equal(await details.getByLabel('任务失败原因', { exact: true }).count(), 0);
        } finally { await f.close(); }
      }
    });

    await t.test('single secret realm tasks settle after one completion and report full completion on desktop and mobile', async () => {
      for (const mobile of [false, true]) {
        const f = await fixture({ runStatus: 'running_daily', dailyStarted: true, secretRealmCompleted: true, secretRealmMode: 'once', mobile });
        try {
          await expectLockedOptions(f.page, '仅刷一次');
          const details = await openDrawer(f.page);
          await details.getByText('日常任务已初步完成，已完成一次秘境探险，正在完成结算并结束本次日常。', { exact: true }).last().waitFor();
          assert.doesNotMatch(await f.page.locator('body').innerText(), /还在扫荡未用完的秘境扫荡券/);
          f.state.status = 'completed';
          await details.getByLabel('任务整体状态', { exact: true }).filter({ hasText: /^任务已完成$/ }).waitFor();
          assert.equal(await details.getByLabel('任务执行进度', { exact: true }).locator('[data-stage="script"]').getAttribute('data-state'), 'completed');
          assert.doesNotMatch(await f.page.locator('body').innerText(), /还在扫荡|正在完成结算并结束本次日常/);
        } finally { await f.close(); }
      }
    });

    await t.test('mobile workbench and task drawer distinguish initial completion from all tickets used', async () => {
      const f = await fixture({ runStatus: 'running_daily', dailyStarted: true, secretRealmCompleted: true, mobile: true });
      try {
        await f.page.locator('.login-card').getByText('日常任务已初步完成', { exact: true }).first().waitFor();
        const sheet = await openDrawer(f.page);
        await sheet.getByLabel('任务整体状态', { exact: true }).filter({ hasText: /^日常任务已初步完成$/ }).waitFor();
        await sheet.getByText('日常任务已初步完成，还在扫荡未用完的秘境扫荡券。', { exact: true }).last().waitFor();
        f.state.status = 'failed'; f.state.errorCode = 'daily_timeout';
        await sheet.getByText('日常任务已完成；已达到执行时限，剩余秘境扫荡已停止。', { exact: true }).last().waitFor();
        assert.equal(await sheet.getByLabel('任务整体状态', { exact: true }).innerText(), '任务已完成');
        assert.equal(await sheet.locator('[data-stage="script"]').getAttribute('data-state'), 'completed');
        assert.equal(await sheet.getByLabel('任务失败原因', { exact: true }).count(), 0);
      } finally { await f.close(); }
    });

    await t.test('an authorized task snapshot blocks another task while its logs are still pending', async () => {
      const f = await fixture({ old: true });
      try {
        await until(() => f.state.oldRequested);
        assert.equal(await f.page.getByRole('button', { name: /^(获取授权二维码|再次运行)$/, disabled: false }).count(), 0);
        assert.equal(await f.page.locator('img[src^="blob:"]').count(), 0);
        f.state.oldGate.resolve();
        await f.page.locator('.login-card').getByText('正在进入游戏', { exact: true }).first().waitFor();
        assert.equal(f.state.calls.some(value => value.startsWith('/api/login-sessions')), false);
      } finally { await f.close(); }
    });
  } finally { await browser?.close(); await server.close(); await rmdir(envDir); }
});
