// Run with: node --test tests/frontend-login-lazy.integration.mjs
// Optional external browser dependencies: PLAYWRIGHT_MODULE and PLAYWRIGHT_CHROMIUM_EXECUTABLE.
// All APIs are intercepted. Vite uses an empty env directory and never starts the backend.
import assert from 'node:assert/strict';
import { closeDrawer, expectLockedOptions, openDrawer, taskDrawer } from './fixtures/task-workspace.mjs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendRoot = path.join(repository, 'src/frontend');
const frontendRequire = createRequire(path.join(frontendRoot, 'package.json'));
let chromium;
let unavailable = '';
try {
  const modulePath = process.env.PLAYWRIGHT_MODULE || frontendRequire.resolve('playwright');
  const moduleUrl = modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href;
  ({ chromium } = await import(moduleUrl));
  if (!chromium) throw new Error('The supplied module does not export chromium');
  const executable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || chromium.executablePath();
  if (!existsSync(executable)) throw new Error('Chromium executable is unavailable');
} catch {
  unavailable = 'Playwright/Chromium unavailable: set PLAYWRIGHT_MODULE and PLAYWRIGHT_CHROMIUM_EXECUTABLE to existing dependencies; no dependencies are installed by this test.';
}

const firstUser = { id: 'lazy-user-one', username: '懒加载测试用户', isAdmin: false };
const secondUser = { id: 'lazy-user-two', username: '第二位测试用户', isAdmin: false };
const sessionId = '11111111-1111-4111-8111-111111111111';
const latestId = '22222222-2222-4222-8222-222222222222';
const pendingId = '33333333-3333-4333-8333-333333333333';
const clockError = '执行服务器时间与任务服务器不同步，请同步执行服务器系统时间后重新申请。';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7nwAAAAASUVORK5CYII=', 'base64');
function session(status = 'qr_ready', expiresAt = Date.now() + 60_000) {
  return { id: sessionId, status, createdAt: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    simulation: true, showGetButton: false, pollAfterMs: 500 };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const callsToLogin = calls => calls.filter(call => call.path.startsWith('/api/login-sessions'));
const generate = page => page.getByRole('button', { name: '获取授权二维码', exact: true });
const qrDialog = page => page.getByRole('dialog', { name: '扫码授权登录', exact: true });
const reopenQr = page => page.getByRole('button', { name: '查看授权二维码', exact: true });
async function closeQrDialog(page) {
  await page.keyboard.press('Escape');
  await qrDialog(page).waitFor({ state: 'hidden' });
}
const equipmentStamina = page => page.locator('input[aria-labelledby="equipment-stamina-label"]');
const secretRealmTitles = { once: '仅刷一次', all: '消耗全部扫荡卷', skip: '不刷秘境' };
const secretRealmTrigger = page => page.getByRole('button', { name: '秘境探险', exact: true });
const secretRealmMode = (page, mode = 'once') => ({
  async check() {
    if (await this.isChecked()) return;
    await secretRealmTrigger(page).click();
    await page.getByRole('menuitemradio', { name: secretRealmTitles[mode], exact: true }).click();
    await page.getByRole('menu').waitFor({ state: 'hidden' });
  },
  isChecked: async () => (await secretRealmTrigger(page).getByText(secretRealmTitles[mode], { exact: true }).count()) > 0,
  isEnabled: () => secretRealmTrigger(page).isEnabled(),
});
const executionLog = page => taskDrawer(page).getByRole('log', { name: '任务执行日志', exact: true });
async function waitFor(predicate, message, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('QR sessions load only after an explicit click', { skip: unavailable || false, timeout: 180_000 }, async t => {
  const run = (name, body) => t.test(name, { skip: process.env.FRONTEND_TEST_PATTERN
    ? !new RegExp(process.env.FRONTEND_TEST_PATTERN).test(name) : false }, body);
  const { createServer } = await import(pathToFileURL(frontendRequire.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(frontendRequire.resolve('@vitejs/plugin-react')).href);
  const { default: tailwindcss } = await import(pathToFileURL(frontendRequire.resolve('@tailwindcss/vite')).href);
  const emptyEnv = await mkdtemp(path.join(os.tmpdir(), 'naruto-login-lazy-env-'));
  const server = await createServer({ configFile: false, root: frontendRoot, envDir: emptyEnv,
    plugins: [react(), tailwindcss()], resolve: { alias: { '@': frontendRoot } },
    server: { host: '127.0.0.1', port: 0, strictPort: true }, logLevel: 'error' });
  let browser;
  try {
    await server.listen();
    const address = server.httpServer.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });

    async function fixture(options = {}) {
      const context = await browser.newContext(options);
      const state = { user: firstUser, calls: [], errors: [], active: () => ({ session: null, showGetButton: true }),
        submit: () => session('queued'), submitStatus: 200, detail: () => session(), afterQr: null, qrResponse: null,
        latest: () => ({ task: null, run: null }),
        events: (taskId, url) => {
          const now = new Date().toISOString();
          return { task: { ...session('expired', Date.now() - 60_000), id: taskId },
            run: { taskId, status: 'starting_emulator', updatedAt: now, startedAt: null, finishedAt: null },
            logs: [], nextCursor: url.searchParams.get('after') || '0-0', hasMore: false, truncated: false };
        } };
      context.on('page', current => current.on('pageerror', error => state.errors.push(error.message)));
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const request = route.request();
        state.calls.push({ path: url.pathname, method: request.method(), query: url.search,
          body: request.method() === 'POST' ? request.postDataJSON() : null });
        let body;
        if (url.pathname === '/api/health') body = { ok: true, environment: 'development' };
        else if (url.pathname === '/api/achievements') body = { totalRequests: 0 };
        else if (url.pathname === '/api/task-runs/history' && request.method() === 'GET') body = { items: [] };
        else if (url.pathname === '/api/auth/me') body = { user: state.user };
        else if (url.pathname === '/api/login-sessions/active') body = await state.active(request);
        else if (url.pathname === '/api/login-sessions' && request.method() === 'POST') body = await state.submit(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}/refresh`) body = await state.refresh(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}/cancel`) body = await state.cancel(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}`) body = await state.detail(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}/qr`) {
          if (state.afterQr) await state.afterQr();
          if (state.qrResponse) return route.fulfill(state.qrResponse).catch(() => {});
          return route.fulfill({ status: 200, contentType: 'image/png', body: png }).catch(() => {});
        } else if (url.pathname === '/api/task-runs/latest') {
          body = await state.latest();
          if (!('run' in body)) body.run = body.task ? (await state.events(body.task.id, new URL(`${origin}/events?after=0-0`))).run : null;
        } else if (/^\/api\/task-runs\/[^/]+\/events$/.test(url.pathname)) {
          const taskId = url.pathname.split('/')[3];
          body = await state.events(taskId, url);
        } else {
          state.errors.push(`Unexpected mocked API: ${request.method()} ${url.pathname}`);
          return route.fulfill({ status: 404, json: {} });
        }
        const status = url.pathname === '/api/login-sessions' && request.method() === 'POST' ? state.submitStatus : 200;
        return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      return { context, page, state, async open() { await page.goto(origin, { waitUntil: 'networkidle' }); await page.getByRole('tablist', { name: '主任务' }).waitFor(); },
        async close() { await context.close(); assert.deepEqual(state.errors, []); } };
    }

    await run('取消申请在扫码窗口和任务台可用，取消后允许重新配置，满十分钟隐藏', async () => {
      for (const [mainTask, status, width, title, extra] of [
        ['daily', 'queued', 1280, /日常任务/, {}],
        ['arena_weekly', 'running_daily', 375, /决斗场周胜/, {}],
        ['team_raid', 'running_daily', 390, /团队副本 · 尾兽战场 · 修罗/,
          { teamRaidMode: 'tailed_beasts', teamRaidRulesVersion: 2 }],
      ]) {
        const f = await fixture({ viewport: { width, height: 750 } });
        try {
          let cancelled = false;
          const task = { ...session(status === 'queued' ? 'queued' : 'qr_ready', Date.now() + 600000),
            userOptions: { mainTask, equipmentStamina: true, secretRealmMode: 'all', ...extra } };
          const snapshot = () => ({ taskId: task.id, updatedAt: task.createdAt,
            startedAt: status === 'queued' ? null : task.createdAt,
            finishedAt: cancelled ? new Date().toISOString() : null,
            status: cancelled ? 'interrupted' : status, ...(cancelled ? { errorCode: 'user_cancelled' } : {}) });
          f.state.submit = f.state.detail = () => task;
          f.state.events = () => ({ task, run: snapshot(), logs: [], nextCursor: '0-0', hasMore: false, truncated: false });
          f.state.cancel = request => {
            assert.equal(request.method(), 'POST');
            cancelled = true;
            return { taskId: task.id, status: 'interrupted' };
          };
          if (status === 'running_daily') f.state.latest = () => ({ task, run: snapshot() });
          await f.open();
          if (status === 'queued') await generate(f.page).click();
          const cancel = f.page.getByRole('button', { name: '取消申请', exact: true });
          await cancel.click();
          const dialog = f.page.getByRole('alertdialog');
          await dialog.getByText(title).waitFor();
          await dialog.getByRole('button', { name: '保留申请' }).click();
          assert.equal(cancelled, false);
          await cancel.click();
          await dialog.getByRole('button', { name: '确认取消' }).click();
          await f.page.getByRole('heading', { name: '申请已取消' }).waitFor();
          await f.page.getByRole('button', { name: '再次运行' }).waitFor();
          assert.equal(await cancel.isVisible(), false);
          assert.equal(f.state.calls.filter(c => c.path.endsWith('/cancel')).length, 1);
          cancelled = false;
          task.createdAt = new Date(Date.now() - 600000).toISOString();
          f.state.latest = () => ({ task, run: snapshot() });
          await f.page.reload({ waitUntil: 'networkidle' });
          await f.page.getByLabel('本次任务配置').waitFor();
          assert.equal(await cancel.isVisible(), false);
        } finally { await f.close(); }
      }
    });

    await run('其他入口取消申请后，网页撤下已显示的二维码并恢复再次运行', async () => {
      const f = await fixture();
      try {
        let cancelled = false;
        const task = session();
        f.state.submit = () => task;
        f.state.events = () => ({ task, run: { taskId: task.id, updatedAt: task.createdAt, startedAt: null,
          finishedAt: cancelled ? new Date().toISOString() : null, status: cancelled ? 'interrupted' : 'waiting_scan',
          ...(cancelled ? { errorCode: 'user_cancelled' } : {}) },
          logs: [], nextCursor: '0-0', hasMore: false, truncated: false });
        await f.open();
        await generate(f.page).click();
        const qr = qrDialog(f.page).getByRole('img');
        await qr.waitFor();
        cancelled = true;
        await qrDialog(f.page).getByText('申请已取消', { exact: true }).waitFor();
        assert.equal(await qr.isVisible(), false);
        await closeQrDialog(f.page);
        await f.page.getByRole('button', { name: '再次运行' }).waitFor();
        assert.equal(f.state.calls.some(c => c.path.endsWith('/cancel')), false);
      } finally { await f.close(); }
    });

    await run('channel and secret realm menus keep page scrolling, background and layout stable on desktop and touch screens', async () => {
      for (const width of [1280, 390]) {
        const touch = width === 390;
        const f = await fixture({ viewport: { width, height: 540 }, hasTouch: touch });
        try {
          await f.open();
          await f.page.evaluate(async () => {
            await Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity)
              .map(animation => animation.finished.catch(() => {})));
            window.scrollTo(0, 160);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          });
          const readLayout = () => f.page.evaluate(() => {
            const bodyStyle = getComputedStyle(document.body);
            const card = document.querySelector('.login-card');
            return { scrollLock: document.body.getAttribute('data-scroll-locked'), overflow: bodyStyle.overflow,
              position: bodyStyle.position, marginRight: bodyStyle.marginRight, pointerEvents: bodyStyle.pointerEvents,
              scrollY: window.scrollY, viewportWidth: document.documentElement.clientWidth,
              backdrop: document.querySelector('.village-backdrop').getBoundingClientRect().toJSON(),
              card: [card.offsetLeft, card.offsetTop, card.offsetWidth, card.offsetHeight],
              portrait: document.querySelector('[aria-label="小南立绘"]').getBoundingClientRect().toJSON() };
          });
          const before = await readLayout();
          assert.ok(before.scrollY > 0, 'exercise an already scrolled page');
          const selector = f.page.getByRole('button', { name: '账号归属', exact: true });
          if (touch) await selector.tap(); else await selector.click();
          await f.page.getByRole('menuitemradio', { name: '安卓 QQ 区', exact: true }).waitFor();
          assert.equal(await f.page.getByRole('menuitemradio').count(), 4);
          assert.equal(await f.page.getByRole('menuitemradio', { name: '安卓 QQ 区', exact: true }).getAttribute('aria-checked'), 'true');
          for (let frame = 0; frame < 8; frame += 1) {
            await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
            assert.deepEqual(await readLayout(), before, 'opening the channel menu must not lock body or move the page');
          }
          await f.page.keyboard.press('Escape');
          await f.page.getByRole('menu').waitFor({ state: 'hidden' });
          assert.deepEqual(await readLayout(), before);
          assert.equal(await selector.evaluate(element => document.activeElement === element), true);
          await selector.press('ArrowDown');
          await f.page.getByRole('menu').waitFor();
          await f.page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio');
          await f.page.keyboard.press('ArrowDown');
          await waitFor(() => f.page.getByRole('menuitemradio', { name: 'iOS QQ 区', exact: true })
            .evaluate(element => document.activeElement === element), 'Keyboard navigation focuses the next login channel');
          await f.page.getByRole('menuitemradio', { name: 'iOS QQ 区', exact: true }).press('Enter');
          await f.page.getByRole('menu').waitFor({ state: 'hidden' });
          await waitFor(async () => (await selector.locator('strong').innerText()) === 'iOS QQ 区', 'Keyboard selection updates the login channel');
          assert.deepEqual(await readLayout(), before);
          const realm = secretRealmTrigger(f.page);
          await realm.scrollIntoViewIfNeeded();
          await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const beforeRealm = await readLayout();
          if (touch) await realm.tap(); else await realm.click();
          await f.page.getByRole('menuitemradio', { name: secretRealmTitles.all, exact: true }).waitFor();
          assert.deepEqual(await f.page.getByRole('menuitemradio').allTextContents(), Object.values(secretRealmTitles));
          assert.equal(await f.page.getByRole('menuitemradio', { name: secretRealmTitles.all, exact: true }).getAttribute('aria-checked'), 'true');
          for (let frame = 0; frame < 8; frame += 1) {
            await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
            assert.deepEqual(await readLayout(), beforeRealm, 'opening the secret realm menu must not lock body or move the page');
          }
          await f.page.keyboard.press('Escape');
          await f.page.getByRole('menu').waitFor({ state: 'hidden' });
          assert.deepEqual(await readLayout(), beforeRealm);
          assert.equal(await realm.evaluate(element => document.activeElement === element), true);
          assert.deepEqual(callsToLogin(f.state.calls), [], 'choosing a channel does not start a login task');
        } finally { await f.close(); }
      }
    });

    for (const [loginType, label, app] of [['android_qq', '安卓 QQ 区', 'QQ'], ['ios_qq', 'iOS QQ 区', 'QQ'],
      ['android_wechat', '安卓微信区', '微信'], ['ios_wechat', 'iOS 微信区', '微信']]) {
      await run(`${label} persists through submission, page recovery and refresh`, async () => {
        const f = await fixture();
        try {
          const activeTask = { ...session(), loginType, userOptions: { equipmentStamina: true, secretRealmMode: 'once' } };
          f.state.submit = () => ({ ...activeTask, status: 'queued' });
          f.state.detail = () => activeTask;
          f.state.refresh = () => ({ ...activeTask, qrRevision: pendingId });
          await f.open();
          const selector = f.page.getByRole('button', { name: '账号归属', exact: true });
          await selector.click();
          await f.page.getByRole('menuitemradio', { name: label, exact: true }).click();
          await secretRealmMode(f.page).check();
          await generate(f.page).click();
          await f.page.locator('img[src^="blob:"]').waitFor();
          assert.equal(callsToLogin(f.state.calls).find(call => call.method === 'POST').body.loginType, loginType);
          assert.deepEqual(callsToLogin(f.state.calls).find(call => call.method === 'POST').body.userOptions, activeTask.userOptions);
          assert.match(await f.page.locator('img[src^="blob:"]').getAttribute('alt'), new RegExp(`手机${app}扫码授权`));
          await closeQrDialog(f.page);
          await expectLockedOptions(f.page, label, secretRealmTitles.once);
          f.state.active = () => ({ session: activeTask, showGetButton: false });
          await f.page.reload({ waitUntil: 'networkidle' });
          await generate(f.page).click();
          await f.page.locator('img[src^="blob:"]').waitFor();
          await qrDialog(f.page).getByRole('button', { name: '刷新二维码', exact: true }).click();
          await f.page.locator('img[src^="blob:"]').waitFor();
          const posts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
          assert.equal(posts.length, 2, 'recovery reuses the original session');
          assert.equal(posts[1].path, `/api/login-sessions/${sessionId}/refresh`);
          assert.deepEqual(posts[1].body, {}, 'refresh uses the task channel saved on the server');
          await closeQrDialog(f.page);
          await expectLockedOptions(f.page, label, secretRealmTitles.once);
        } finally { await f.close(); }
      });
    }

    await run('without a task, initial visit, reload, new tab, focus and storage do not request QR sessions', async () => {
      const f = await fixture();
      try {
        await f.open();
        assert.equal(await generate(f.page).isEnabled(), true);
        assert.deepEqual(callsToLogin(f.state.calls), []);
        await f.page.reload({ waitUntil: 'networkidle' });
        await generate(f.page).waitFor();
        const tab = await f.context.newPage();
        await tab.goto(origin, { waitUntil: 'networkidle' });
        await generate(tab).waitFor();
        await f.page.evaluate(({ userId, pendingId }) => {
          const now = Date.now();
          window.dispatchEvent(new Event('focus'));
          const value = JSON.stringify({ requestId: pendingId, createdAt: now, expiresAt: now + 120_000 });
          localStorage.setItem(`naruto-login:pending:${userId}`, value);
          window.dispatchEvent(new StorageEvent('storage', { key: `naruto-login:pending:${userId}`, newValue: value }));
          window.dispatchEvent(new StorageEvent('storage', { key: 'naruto-login:session-changed', newValue: `${userId}:${now}` }));
        }, { userId: firstUser.id, pendingId });
        assert.equal(f.state.calls.filter(call => call.path.endsWith('/events')).length, 0);
        assert.deepEqual(callsToLogin(f.state.calls), []);
        assert.equal(await generate(f.page).isEnabled(), true);
        assert.ok(f.state.calls.some(call => call.path === '/api/auth/me'));
      } finally { await f.close(); }
    });

    await run('click restores an existing QR; closing and reopening reuse its image and deadline', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      try {
        const activeTask = session();
        f.state.active = () => ({ session: activeTask, showGetButton: false });
        f.state.detail = () => activeTask;
        await f.page.clock.install();
        await f.open();
        await generate(f.page).click();
        const dialog = qrDialog(f.page);
        const image = dialog.getByRole('img', { name: /登录二维码/ });
        await image.waitFor();
        const url = await image.getAttribute('src');
        assert.match(url, /^blob:/);
        const timer = dialog.getByRole('timer');
        const initial = await timer.textContent();
        assert.match(initial, /^00:\d\d$|^01:00$/);
        await closeQrDialog(f.page);
        await reopenQr(f.page).and(f.page.locator(':focus')).waitFor();
        await f.page.clock.fastForward(12_000);
        await reopenQr(f.page).press('Enter');
        await image.waitFor();
        assert.equal(await image.getAttribute('src'), url);
        assert.ok((await timer.textContent()) < initial, 'closing the dialog does not reset the server deadline');
        const calls = callsToLogin(f.state.calls);
        assert.equal(calls[0].path, '/api/login-sessions/active');
        assert.equal(calls.filter(call => call.path.endsWith('/qr')).length, 1);
        assert.equal(calls.filter(call => call.method === 'POST').length, 0);
      } finally { await f.close(); }
    });

    for (const enabled of [true, false]) {
      await run(`equipment stamina selection submits ${enabled} inside userOptions`, async () => {
        const f = await fixture();
        try {
          f.state.submit = request => ({ ...session('queued'), userOptions: request.postDataJSON().userOptions });
          f.state.detail = () => ({ ...session(), userOptions: { equipmentStamina: enabled } });
          await f.open();
          assert.equal(await equipmentStamina(f.page).isChecked(), true);
          assert.equal(await equipmentStamina(f.page).isEnabled(), true);
          assert.equal(await secretRealmMode(f.page).isChecked(), false);
          await equipmentStamina(f.page).setChecked(enabled);
          if (!enabled) {
            await f.page.setViewportSize({ width: 390, height: 844 });
            const screenshotPath = path.join(repository, '.data/login-lazy-integration/equipment-stamina-mobile.png');
            await mkdir(path.dirname(screenshotPath), { recursive: true });
            await f.page.screenshot({ path: screenshotPath, fullPage: true });
            t.diagnostic(`Equipment stamina selection screenshot: ${screenshotPath}`);
          }
          await generate(f.page).click();
          await f.page.locator('img[src^="blob:"]').waitFor();
          const posts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
          assert.equal(posts.length, 1);
          assert.deepEqual(posts[0].body.userOptions, { equipmentStamina: enabled, secretRealmMode: 'all' });
          assert.deepEqual(Object.keys(posts[0].body).sort(), ['loginType', 'requestId', 'userOptions']);
          await closeQrDialog(f.page);
          await expectLockedOptions(f.page, enabled ? '已开启自动刷取装备' : '已停止自动刷取装备', secretRealmTitles.all);
        } finally { await f.close(); }
      });
    }

    for (const mode of ['once', 'all', 'skip']) {
      await run(`secret realm ${mode} selection submits in the complete options JSON`, async () => {
        const mobile = mode !== 'all';
        const f = await fixture({ viewport: { width: mobile ? 390 : 1280, height: 844 }, hasTouch: mobile });
        try {
          const selected = { equipmentStamina: true, secretRealmMode: mode };
          f.state.submit = request => ({ ...session('queued'), userOptions: request.postDataJSON().userOptions });
          f.state.detail = () => ({ ...session(), userOptions: selected });
          await f.open();
          assert.equal(await secretRealmMode(f.page).isChecked(), false);
          assert.equal(await secretRealmMode(f.page, 'all').isChecked(), true, 'All tickets is the default');
          assert.equal(await f.page.getByRole('menuitemradio').count(), 0, 'Secret realm choices remain collapsed until opened');
          assert.equal(await secretRealmMode(f.page).isEnabled(), true);
          assert.equal(await equipmentStamina(f.page).isChecked(), true);
          await secretRealmMode(f.page).check();
          await secretRealmMode(f.page, mode).check();
          assert.equal(await equipmentStamina(f.page).isChecked(), true, 'Selecting a secret realm mode does not change equipment stamina');
          await generate(f.page).click();
          await f.page.locator('img[src^="blob:"]').waitFor();
          const posts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
          assert.equal(posts.length, 1);
          assert.deepEqual(posts[0].body.userOptions, selected);
          assert.deepEqual(Object.keys(posts[0].body).sort(), ['loginType', 'requestId', 'userOptions']);
          await closeQrDialog(f.page);
          await expectLockedOptions(f.page, secretRealmTitles[mode]);
          assert.equal(await f.page.getByRole('menuitemradio').count(), 0);
        } finally { await f.close(); }
      });
    }

    await run('secret realm menu supports keyboard selection with reduced motion', async () => {
      const f = await fixture({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
      try {
        await f.open();
        const trigger = secretRealmTrigger(f.page);
        await trigger.focus();
        await trigger.press('ArrowDown');
        const menu = f.page.getByRole('menu');
        await menu.waitFor();
        assert.ok(await menu.evaluate(element => parseFloat(getComputedStyle(element).animationDuration) < .001));
        await f.page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio');
        await f.page.keyboard.press('End');
        await f.page.locator('[role=menuitemradio]:focus').filter({ hasText: secretRealmTitles.skip }).waitFor();
        await f.page.keyboard.press('Enter');
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await secretRealmMode(f.page, 'skip').isChecked(), true);
        await trigger.press('ArrowDown');
        await menu.waitFor();
        await f.page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio');
        await f.page.keyboard.press('Home');
        await f.page.locator('[role=menuitemradio]:focus').filter({ hasText: secretRealmTitles.once }).waitFor();
        await f.page.keyboard.press('Enter');
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await secretRealmMode(f.page).isChecked(), true);
        assert.deepEqual(callsToLogin(f.state.calls), [], 'Choosing a mode never dispatches a login task');
      } finally { await f.close(); }
    });

    await run('an existing session replaces the new selection with its actual saved options', async () => {
      const f = await fixture();
      try {
        f.state.active = () => ({ session: { ...session(), userOptions: { equipmentStamina: false } }, showGetButton: false });
        await f.open();
        assert.equal(await equipmentStamina(f.page).isChecked(), true);
        await secretRealmMode(f.page).check();
        await generate(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        await closeQrDialog(f.page);
        await expectLockedOptions(f.page, '已停止自动刷取装备', secretRealmTitles.all);
        assert.equal(callsToLogin(f.state.calls).filter(call => call.method === 'POST').length, 0);
      } finally { await f.close(); }
    });

    await run('legacy boolean choices restore as once or all without creating another task', async () => {
      for (const legacy of [true, false]) {
        const f = await fixture();
        try {
          f.state.active = () => ({ session: { ...session(), userOptions: { equipmentStamina: true, secretRealmOnce: legacy } }, showGetButton: false });
          await f.open();
          await secretRealmMode(f.page, 'skip').check();
          await generate(f.page).click();
          await f.page.locator('img[src^="blob:"]').waitFor();
          await closeQrDialog(f.page);
          await expectLockedOptions(f.page, legacy ? secretRealmTitles.once : secretRealmTitles.all);
          assert.equal(callsToLogin(f.state.calls).filter(call => call.method === 'POST').length, 0);
        } finally { await f.close(); }
      }
    });

    await run('pending intent stores selection atomically and restores it locked after reload', async () => {
      const f = await fixture();
      const gate = deferred();
      try {
        let submissions = 0;
        f.state.submit = async request => {
          if (++submissions === 1) await gate.promise;
          return { ...session('queued'), userOptions: request.postDataJSON().userOptions };
        };
        f.state.detail = () => ({ ...session(), userOptions: { equipmentStamina: false, secretRealmMode: 'once' } });
        await f.open();
        await equipmentStamina(f.page).uncheck();
        await secretRealmMode(f.page).check();
        await generate(f.page).click();
        await waitFor(() => callsToLogin(f.state.calls).some(call => call.method === 'POST'), 'First request should be submitted');
        const intent = await f.page.evaluate(userId => JSON.parse(localStorage.getItem(`naruto-login:pending:${userId}`)), firstUser.id);
        assert.deepEqual(intent.userOptions, { equipmentStamina: false, secretRealmMode: 'once' });
        await qrDialog(f.page).waitFor();
        const options = f.page.locator('#run-options');
        assert.equal(await options.isVisible(), true);
        assert.equal(await options.locator('#login-channel-trigger').isDisabled(), true);
        assert.equal(await equipmentStamina(f.page).isDisabled(), true);
        await closeQrDialog(f.page);
        await expectLockedOptions(f.page, '已停止自动刷取装备', secretRealmTitles.once);
        await f.page.reload({ waitUntil: 'networkidle' });
        const resume = f.page.getByRole('button', { name: '继续本次申请', exact: true });
        await resume.waitFor();
        await expectLockedOptions(f.page, '已停止自动刷取装备', secretRealmTitles.once);
        assert.equal(callsToLogin(f.state.calls).filter(call => call.method === 'POST').length, 1);
        await resume.click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        const posts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
        assert.equal(posts.length, 2);
        assert.deepEqual(posts.map(call => call.body), [
          { requestId: intent.requestId, userOptions: { equipmentStamina: false, secretRealmMode: 'once' }, loginType: 'android_qq' },
          { requestId: intent.requestId, userOptions: { equipmentStamina: false, secretRealmMode: 'once' }, loginType: 'android_qq' },
        ]);
      } finally { gate.resolve(); await f.close(); }
    });

    await run('automatic and manual retries keep the original options and request ID', async () => {
      const f = await fixture();
      try {
        f.state.submitStatus = 503;
        f.state.submit = () => ({ error: '模拟网络中断，请重试查询。' });
        await f.open();
        await equipmentStamina(f.page).uncheck();
        await secretRealmMode(f.page, 'skip').check();
        await generate(f.page).click();
        await qrDialog(f.page).getByRole('button', { name: '继续本次申请', exact: true }).waitFor();
        await closeQrDialog(f.page);
        await expectLockedOptions(f.page, '已停止自动刷取装备', secretRealmTitles.skip);
        const firstPosts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
        assert.equal(firstPosts.length, 3);
        f.state.submitStatus = 200;
        f.state.submit = request => ({ ...session('queued'), userOptions: request.postDataJSON().userOptions });
        f.state.detail = () => ({ ...session(), userOptions: { equipmentStamina: false, secretRealmMode: 'skip' } });
        await f.page.getByRole('button', { name: '继续本次申请', exact: true }).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        const posts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
        assert.equal(posts.length, 4);
        for (const post of posts) assert.deepEqual(post.body, {
          requestId: firstPosts[0].body.requestId, userOptions: { equipmentStamina: false, secretRealmMode: 'skip' }, loginType: 'android_qq',
        });
      } finally { await f.close(); }
    });

    await run('click with no active session creates once and polls until its QR is ready', async () => {
      const f = await fixture();
      try {
        let details = 0;
        f.state.detail = () => session(++details === 1 ? 'preparing_qr' : 'qr_ready');
        await f.open();
        await generate(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        const calls = callsToLogin(f.state.calls);
        assert.deepEqual(calls.slice(0, 2).map(call => [call.method, call.path]), [
          ['GET', '/api/login-sessions/active'], ['POST', '/api/login-sessions'],
        ]);
        assert.equal(calls.filter(call => call.method === 'POST').length, 1);
        assert.equal(details, 2);
        assert.equal(calls.at(-1).path, `/api/login-sessions/${sessionId}/qr`);
      } finally { await f.close(); }
    });

    await run('reload with a saved pending intent stays idle; clicking reuses the same requestId', async () => {
      const f = await fixture();
      try {
        await f.open();
        await f.page.evaluate(({ userId, requestId }) => {
          const now = Date.now();
          localStorage.setItem(`naruto-login:pending:${userId}`, JSON.stringify({ requestId, createdAt: now, expiresAt: now + 120_000 }));
        }, { userId: firstUser.id, requestId: pendingId });
        await f.page.reload({ waitUntil: 'networkidle' });
        const resume = f.page.getByRole('button', { name: '继续本次申请', exact: true });
        await resume.waitFor();
        assert.deepEqual(callsToLogin(f.state.calls), []);
        await resume.click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        const posts = callsToLogin(f.state.calls).filter(call => call.method === 'POST');
        assert.equal(posts.length, 1);
        assert.equal(posts[0].body.requestId, pendingId);
      } finally { await f.close(); }
    });

    await run('QR expiry checks once for a claimed occupancy lease before ending', async () => {
      const f = await fixture();
      try {
        const expiring = session('qr_ready');
        f.state.active = () => ({ session: expiring, showGetButton: false });
        await f.open();
        expiring.expiresAt = new Date(Date.now() + 1_800).toISOString();
        await generate(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        await qrDialog(f.page).getByText('等待登录超时', { exact: true }).waitFor();
        await closeQrDialog(f.page);
        await f.page.locator('.task-result').getByRole('heading', { name: '等待登录超时', exact: true }).waitFor();
        assert.equal(await f.page.locator('img[src^="blob:"]').count(), 0);
        assert.equal(callsToLogin(f.state.calls).filter(call => call.path.endsWith('/active')).length, 2);
        f.state.active = () => ({ session: session('qr_ready', Date.now() + 60_000), showGetButton: false });
        await f.page.getByRole('button', { name: '再次运行', exact: true }).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        assert.equal(callsToLogin(f.state.calls).filter(call => call.path.endsWith('/active')).length, 3);
      } finally { await f.close(); }
    });

    await run('switching account cancels the old active query and does not fetch the previous account QR', async () => {
      const f = await fixture();
      const gate = deferred();
      try {
        f.state.active = async () => { await gate.promise; return { session: session(), showGetButton: false }; };
        await f.open();
        await equipmentStamina(f.page).uncheck();
        await secretRealmMode(f.page).check();
        await generate(f.page).click();
        await waitFor(() => callsToLogin(f.state.calls).length === 1, 'First account should issue active query');
        f.state.user = secondUser;
        await f.page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', {
          key: 'naruto-login:auth-changed', newValue: `${Date.now()}:test-switch`,
        })));
        await f.page.getByTitle(secondUser.username, { exact: true }).waitFor();
        await generate(f.page).waitFor();
        gate.resolve();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(await f.page.locator('img[src^="blob:"]').count(), 0);
        assert.deepEqual(callsToLogin(f.state.calls).map(call => call.path), ['/api/login-sessions/active']);
        assert.equal(await generate(f.page).isEnabled(), true);
        assert.equal(await equipmentStamina(f.page).isChecked(), true);
        assert.equal(await equipmentStamina(f.page).isEnabled(), true);
        assert.equal(await secretRealmMode(f.page).isChecked(), false, 'Changing account clears the previous account secret realm choice');
        assert.equal(await secretRealmMode(f.page).isEnabled(), true);
      } finally { gate.resolve(); await f.close(); }
    });

    await run('live logs follow QR preparation and script execution, survive QR expiry and reload, then complete', async () => {
      const f = await fixture();
      try {
        let created;
        let qrStatus = 'queued';
        let runStatus = 'starting_emulator';
        let startedAt = null;
        const logs = [];
        const milestone = message => logs.push({ id: `${logs.length + 1}-0`, time: new Date().toISOString(), level: 'INFO', message });
        f.state.latest = () => ({ task: created ? { ...created, status: qrStatus } : null });
        f.state.submit = request => {
          created = { ...session('queued'), userOptions: request.postDataJSON().userOptions };
          milestone('登录申请已提交，等待执行。');
          return created;
        };
        f.state.detail = () => ({ ...created, status: qrStatus });
        f.state.events = (taskId, url) => {
          const after = Number((url.searchParams.get('after') || '0-0').split('-')[0]);
          const now = new Date().toISOString();
          return { task: { ...created, id: taskId, status: qrStatus },
            run: { taskId, status: runStatus, updatedAt: now, startedAt,
              finishedAt: runStatus === 'completed' ? now : null, ...(startedAt ? { actionIndex: 2, actionTotal: 38 } : {}) },
            logs: logs.filter(log => Number(log.id.split('-')[0]) > after),
            nextCursor: `${logs.length}-0`, hasMore: false, truncated: false };
        };
        await f.open();
        await openDrawer(f.page);
        const logArea = executionLog(f.page);
        await logArea.getByText('当前没有实时日志。', { exact: true }).waitFor();
        await closeDrawer(f.page);
        await equipmentStamina(f.page).uncheck();
        await secretRealmMode(f.page).check();
        await generate(f.page).click();
        await qrDialog(f.page).waitFor();
        await closeQrDialog(f.page);
        await openDrawer(f.page);
        await logArea.getByText(logs.at(-1).message, { exact: true }).waitFor();
        qrStatus = 'preparing_qr';
        runStatus = 'preparing_qr';
        milestone('游戏已打开，正在获取二维码。');
        await executionLog(f.page).getByText(logs.at(-1).message, { exact: true }).waitFor();
        await closeDrawer(f.page);
        qrStatus = 'qr_ready';
        runStatus = 'waiting_scan';
        milestone('二维码已就绪，等待扫码登录。');
        await reopenQr(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        await closeQrDialog(f.page);
        await openDrawer(f.page);
        await logArea.getByText(logs.at(-1).message, { exact: true }).waitFor();
        await closeDrawer(f.page);
        await reopenQr(f.page).click();
        await qrDialog(f.page).getByRole('img', { name: /登录二维码/ }).waitFor();
        runStatus = 'running_daily';
        startedAt = new Date().toISOString();
        milestone('登录完成，开始执行日常脚本。');
        await qrDialog(f.page).getByText('脚本执行中', { exact: true }).waitFor();
        assert.equal(await qrDialog(f.page).getByRole('img', { name: /登录二维码/ }).count(), 0);
        await qrDialog(f.page).getByRole('button', { name: '查看任务进度与记录', exact: true }).click();
        await qrDialog(f.page).waitFor({ state: 'hidden' });
        await taskDrawer(f.page).locator(':focus').waitFor();
        await logArea.getByText(logs.at(-1).message, { exact: true }).waitFor();
        await closeDrawer(f.page);
        await expectLockedOptions(f.page, '已停止自动刷取装备', secretRealmTitles.once);
        await openDrawer(f.page);
        const workbench = f.page.locator('.login-card');
        await workbench.getByText('脚本执行中', { exact: true }).waitFor();
        const screenshotPath = path.join(repository, '.data/login-lazy-integration/running-daily.png');
        await mkdir(path.dirname(screenshotPath), { recursive: true });
        await f.page.screenshot({ path: screenshotPath, fullPage: true });
        t.diagnostic(`Running script screenshot: ${screenshotPath}`);
        const loginCalls = callsToLogin(f.state.calls).length;
        // Move only this isolated page's clock beyond the QR TTL; no fixed wait for the full TTL.
        await f.page.evaluate(() => { const realNow = Date.now; Date.now = () => realNow() + 120_000; });
        await f.page.waitForTimeout(1_100);
        assert.equal(await generate(f.page).isVisible(), false, 'Confirmed execution keeps QR generation unavailable');
        assert.equal(await workbench.getByText('脚本执行中', { exact: true }).isVisible(), true);
        assert.equal(await workbench.getByText('获取失败', { exact: true }).count(), 0);
        assert.equal(callsToLogin(f.state.calls).length, loginCalls);
        qrStatus = 'expired';
        created.expiresAt = new Date(Date.now() - 1_000).toISOString();
        await f.page.reload({ waitUntil: 'networkidle' });
        await openDrawer(f.page);
        await logArea.getByText(logs.at(-1).message, { exact: true }).waitFor();
        await closeDrawer(f.page);
        await expectLockedOptions(f.page, '已停止自动刷取装备', secretRealmTitles.once);
        assert.equal(await f.page.locator('img[src^="blob:"]').count(), 0);
        assert.equal(callsToLogin(f.state.calls).length, loginCalls, 'Restoring script progress must not load the QR');
        runStatus = 'completed';
        milestone('日常脚本执行完成。');
        await workbench.getByText('任务已完成', { exact: true }).waitFor();
        await f.page.getByRole('button', { name: '修改配置', exact: true }).click();
        assert.equal(await equipmentStamina(f.page).isEnabled(), true, 'Completed tasks allow configuring the next request');
        await equipmentStamina(f.page).uncheck();
        assert.equal(await equipmentStamina(f.page).isChecked(), false);
        await equipmentStamina(f.page).check();
        assert.equal(await equipmentStamina(f.page).isChecked(), true);
        assert.equal(await secretRealmMode(f.page).isEnabled(), true, 'After completion the next task can change its secret realm choice');
        await secretRealmMode(f.page).check();
        assert.equal(await secretRealmMode(f.page).isChecked(), true);
        await secretRealmMode(f.page, 'all').check();
        assert.equal(await secretRealmMode(f.page).isChecked(), false);
        await openDrawer(f.page);
        await logArea.getByText(logs.at(-1).message, { exact: true }).waitFor();
        for (const entry of logs) assert.equal(await logArea.getByText(entry.message, { exact: true }).isVisible(), true);
        assert.equal(callsToLogin(f.state.calls).length, loginCalls);
      } finally { await f.close(); }
    });

    await run('terminal task logs refresh empty pages and read only one batch per downward gesture', async () => {
      const f = await fixture({ hasTouch: true, reducedMotion: 'reduce' });
      try {
        const failedTask = { ...session('expired', Date.now() - 60_000), id: latestId };
        const time = new Date().toISOString();
        const run = { taskId: latestId, status: 'failed', updatedAt: time, startedAt: time, finishedAt: time,
          logSource: 'sls', logCursor: '999-0', errorCode: 'daily_failed' };
        let ready = false;
        f.state.latest = () => ({ task: failedTask, run });
        f.state.events = (_taskId, url) => {
          const after = url.searchParams.get('after');
          const logs = !ready ? [] : after === '0-0' ? [{ id: '1-0', time, level: 'INFO', message: '已有日志' }]
            : after === '1-0' ? [{ id: '2-0', time, level: 'INFO', message: '任务结束后追加的日志' }] : [];
          return { task: failedTask, run, logs, nextCursor: logs.at(-1)?.id || after,
            hasMore: logs[0]?.id === '1-0', truncated: false };
        };
        await f.open(); await openDrawer(f.page);
        const area = executionLog(f.page);
        await area.waitFor();
        const reads = () => f.state.calls.filter(call => call.path.endsWith('/events'));
        assert.equal(reads().length, 1);
        await area.scrollIntoViewIfNeeded();
        const box = await area.boundingBox();
        const cdp = await f.context.newCDPSession(f.page);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 20 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await cdp.detach();
        await waitFor(() => reads().length === 2, 'Empty terminal logs must be refreshable');
        await f.page.waitForTimeout(850);
        ready = true; await area.hover(); await f.page.mouse.wheel(0, 100);
        await area.getByText('已有日志', { exact: true }).waitFor();
        await f.page.waitForTimeout(850);
        assert.equal(reads().length, 3, 'hasMore does not automatically drain a finished task');
        assert.equal(await area.getByText('任务结束后追加的日志', { exact: true }).count(), 0);
        await area.focus(); await f.page.keyboard.press('PageDown');
        await area.getByText('任务结束后追加的日志', { exact: true }).waitFor();
        assert.equal(await area.getByText('已有日志', { exact: true }).count(), 1);
        assert.deepEqual(reads().map(call => call.query), ['?after=0-0', '?after=0-0', '?after=0-0', '?after=1-0']);
        await f.page.waitForTimeout(850); assert.equal(reads().length, 4);
      } finally { await f.close(); }
    });

    await run('restoring a failed script shows the result on the workbench and keeps the failure log when switching tabs', async () => {
      const f = await fixture();
      try {
        const failedTask = { ...session('expired', Date.now() - 60_000), id: latestId };
        f.state.latest = () => ({ task: failedTask });
        f.state.events = taskId => {
          const time = new Date().toISOString();
          return { task: failedTask,
            run: { taskId, status: 'failed', updatedAt: time, startedAt: time, finishedAt: time, errorCode: 'daily_failed' },
            logs: [{ id: '1-0', time, level: 'ERROR', message: '日常脚本执行失败，请检查执行环境后重试。' }],
            nextCursor: '1-0', hasMore: false, truncated: false };
        };
        await f.open();
        await f.page.locator('.task-result').getByText('脚本执行失败', { exact: true }).waitFor();
        await openDrawer(f.page);
        const log = executionLog(f.page);
        await log.getByText('日常脚本执行失败，请检查执行环境后重试。', { exact: true }).waitFor();
        const historyReads = () => f.state.calls.filter(call => call.path === '/api/task-runs/history');
        assert.equal(historyReads().length, 0);
        const drawer = taskDrawer(f.page);
        const historyTab = drawer.getByRole('tab', { name: '历史任务清单', exact: true });
        const liveTab = drawer.getByRole('tab', { name: '实时终端日志', exact: true });
        await historyTab.click();
        await log.waitFor({ state: 'hidden' });
        await waitFor(() => historyReads().length === 1, 'History loads when first opened');
        await liveTab.click();
        await log.getByText('日常脚本执行失败，请检查执行环境后重试。', { exact: true }).waitFor();
        await historyTab.click();
        await liveTab.click();
        assert.equal(historyReads().length, 1, 'Switching between tabs reuses the history response');
        assert.deepEqual(callsToLogin(f.state.calls), []);
      } finally { await f.close(); }
    });

    await run('an accepted session keeps its execution records visible when reading the QR image fails', async () => {
      const f = await fixture();
      try {
        f.state.latest = () => ({ task: null });
        f.state.active = () => ({ session: session(), showGetButton: false });
        f.state.qrResponse = { status: 400, json: { error: '本次二维码图片暂时无法读取，请重试查询。' } };
        const message = '已接受申请的执行记录仍可查看。';
        f.state.events = (taskId, url) => {
          const time = new Date().toISOString();
          return { task: { ...session(), id: taskId },
            run: { taskId, status: 'running_daily', updatedAt: time, startedAt: time, finishedAt: null },
            logs: url.searchParams.get('after') === '0-0' ? [{ id: '1-0', time, level: 'INFO', message }] : [],
            nextCursor: '1-0', hasMore: false, truncated: false };
        };
        await f.open();
        await generate(f.page).click();
        await qrDialog(f.page).waitFor();
        await closeQrDialog(f.page);
        await openDrawer(f.page);
        await executionLog(f.page).getByText(message, { exact: true }).waitFor();
        assert.equal(callsToLogin(f.state.calls).filter(call => call.method === 'POST').length, 0);
      } finally { await f.close(); }
    });

    await run('worker clock failure is visible in QR and ERROR logs, survives expiry, and restores logs after reload', async () => {
      const f = await fixture();
      try {
        let created;
        let failed = false;
        f.state.latest = () => ({ task: failed ? { ...created, status: 'failed' } : null });
        f.state.submit = () => {
          created = session('queued', Date.now() + 2_500);
          return created;
        };
        f.state.detail = () => {
          failed = true;
          return { ...created, status: 'failed', showGetButton: true, errorCode: 'worker_clock_skew', error: clockError };
        };
        f.state.events = (taskId, url) => {
          const time = new Date().toISOString();
          const after = url.searchParams.get('after') || '0-0';
          const logs = failed && after === '0-0'
            ? [{ id: '1-0', time, level: 'ERROR', message: clockError }] : [];
          return { task: { ...created, id: taskId, status: failed ? 'failed' : 'queued' },
            run: { taskId, status: failed ? 'failed' : 'starting_emulator', updatedAt: time,
              startedAt: null, finishedAt: failed ? time : null, ...(failed ? { errorCode: 'worker_clock_skew' } : {}) },
            logs, nextCursor: logs.length ? '1-0' : after, hasMore: false, truncated: false };
        };
        await f.open();
        await generate(f.page).click();
        const qrCard = f.page.locator('.login-card');
        await qrDialog(f.page).getByText(clockError, { exact: true }).waitFor();
        await closeQrDialog(f.page);
        await qrCard.getByText(clockError, { exact: true }).waitFor();
        await openDrawer(f.page);
        const logArea = executionLog(f.page);
        const errorBody = logArea.getByText(clockError, { exact: true });
        await errorBody.waitFor();
        assert.equal(await logArea.getByText(/^(错误|ERROR)$/).count(), 0);
        assert.ok(await errorBody.evaluate(el => el.classList.contains('text-rose-500')));
        assert.equal(callsToLogin(f.state.calls).filter(call => call.method === 'POST').length, 1);
        assert.equal(callsToLogin(f.state.calls).filter(call => call.path.endsWith('/qr')).length, 0);
        const loginCalls = callsToLogin(f.state.calls).length;
        await f.page.waitForTimeout(Math.max(0, Date.parse(created.expiresAt) - Date.now()) + 1_100);
        await closeDrawer(f.page);
        assert.equal(await qrCard.getByText(clockError, { exact: true }).isVisible(), true);
        assert.equal(await qrCard.getByText('二维码已过期', { exact: true }).count(), 0);
        assert.equal(callsToLogin(f.state.calls).length, loginCalls);
        await f.page.reload({ waitUntil: 'networkidle' });
        await f.page.getByRole('button', { name: '再次运行', exact: true }).waitFor();
        await openDrawer(f.page);
        await logArea.getByText(clockError, { exact: true }).waitFor();
        assert.equal(callsToLogin(f.state.calls).length, loginCalls, 'Reload must restore run logs without querying QR sessions');
        assert.ok(f.state.calls.filter(call => call.path === '/api/task-runs/latest').length >= 2);
      } finally { await f.close(); }
    });

    await run('failed run exposes its clock error code even when no log entries remain', async () => {
      const f = await fixture();
      try {
        const failedTask = { ...session('failed', Date.now() - 60_000), id: latestId };
        f.state.latest = () => ({ task: failedTask });
        f.state.events = taskId => {
          const time = new Date().toISOString();
          return { task: failedTask,
            run: { taskId, status: 'failed', updatedAt: time, startedAt: null, finishedAt: time, errorCode: 'worker_clock_skew' },
            logs: [], nextCursor: '0-0', hasMore: false, truncated: false };
        };
        await f.open();
        await f.page.locator('.task-result').getByText(clockError, { exact: true }).waitFor();
        await openDrawer(f.page);
        await executionLog(f.page).getByText('本次任务未留下详细执行日志。', { exact: true }).waitFor();
        assert.equal(await executionLog(f.page).getByText(clockError, { exact: true }).count(), 0);
        assert.deepEqual(callsToLogin(f.state.calls), []);
      } finally { await f.close(); }
    });
  } finally {
    await browser?.close();
    await server.close();
    await rmdir(emptyEnv);
  }
});
