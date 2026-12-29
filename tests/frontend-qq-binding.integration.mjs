// Real App browser tests. Vite uses an empty env directory; every API is intercepted.
// Run with existing PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM_EXECUTABLE when needed.
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(repository, 'src/frontend');
const require = createRequire(path.join(root, 'package.json'));
let chromium, skip = '';
try {
  const entry = process.env.PLAYWRIGHT_MODULE || require.resolve('playwright');
  ({ chromium } = await import(entry.startsWith('file:') ? entry : pathToFileURL(path.resolve(entry)).href));
  if (!existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || chromium.executablePath())) throw new Error();
} catch { skip = 'Set PLAYWRIGHT_MODULE and PLAYWRIGHT_CHROMIUM_EXECUTABLE to existing browser dependencies.'; }

const now = Date.parse('2026-10-26T08:00:00.000Z');
const boundAt = '2026-10-25T08:00:00.000Z';
const challengeId = '70000000-0000-4000-8000-000000000001';
const replacementChallengeId = '70000000-0000-4000-8000-000000000002';
const officialChallengeId = '80000000-0000-4000-8000-000000000001';
const user = { id: 'qq-user-one', username: '第一位用户', isAdmin: false };
const secondUser = { id: 'qq-user-two', username: '第二位用户', isAdmin: false };
const unbound = () => ({ enabled: true, binding: null, challenge: null });
const challenge = (lifetime = 300_000) => ({
  id: challengeId, expiresAt: new Date(now + lifetime).toISOString(),
});
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function waitFor(predicate, message) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function openNavigation(page) {
  if (page.viewportSize().width < 1024 && !await page.locator('.nav-drawer').isVisible()) {
    await page.getByRole('button', { name: '打开导航菜单' }).click();
    await page.clock.runFor(350);
  }
}

async function selectBinding(page, name = '绑定HUY2') {
  await openNavigation(page);
  await page.getByRole('button', { name: '绑定QQ', exact: true }).click();
  await page.clock.runFor(200);
  await page.getByRole('menuitem', { name, exact: true }).click();
  await page.clock.runFor(200);
}

async function assertFitsViewport(locator) {
  const layout = await locator.evaluate(element => ({
    left: element.getBoundingClientRect().left,
    right: element.getBoundingClientRect().right,
    width: innerWidth,
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  assert.ok(layout.left >= 0 && layout.right <= layout.width, 'binding UI stays inside the viewport');
  assert.ok(layout.scrollWidth <= layout.clientWidth, 'binding UI has no horizontal overflow');
}

async function screenshot(page, name) {
  const directory = path.join(repository, 'test-results/robot-binding-menu');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ animations: 'disabled', path: path.join(directory, name) });
}

test('QQ group binding lifecycle in the real account page', { skip: skip || false, timeout: 120_000 }, async t => {
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(require.resolve('@vitejs/plugin-react')).href);
  const { default: tailwindcss } = await import(pathToFileURL(require.resolve('@tailwindcss/vite')).href);
  const envDir = await mkdtemp(path.join(os.tmpdir(), 'naruto-qq-binding-empty-env-'));
  const server = await createServer({ configFile: false, root, envDir, plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': root } }, server: { host: '127.0.0.1', port: 0,
      fs: { allow: [repository, realpathSync(path.join(root, 'node_modules'))] } }, logLevel: 'error' });
  let browser;
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });

    async function fixture(width = 1280, signedInUser = user, touch = false) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch,
        permissions: ['clipboard-read', 'clipboard-write'] });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.clock.install({ time: new Date(now) });
      const state = { user: signedInUser, status: unbound(), calls: [], errors: [], read: null, generate: null,
        officialStatus: unbound(), officialCalls: [], officialRead: null };
      page.on('pageerror', error => state.errors.push(error.message));
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const method = route.request().method();
        const reply = (json, status = 200) => route.fulfill({ status, json }).catch(() => {});
        if (url.pathname === '/api/auth/me') return reply({ user: state.user });
        if (url.pathname === '/api/auth/logout') { state.user = null; return reply({ ok: true }); }
        if (url.pathname === '/api/health') return reply({ ok: true, environment: 'test' });
        if (url.pathname === '/api/achievements') return reply({ totalRequests: 0 });
        if (url.pathname === '/api/task-runs/latest') return reply({ task: null, run: null });
        if (url.pathname.startsWith('/api/qq-number-binding')) {
          state.calls.push({ method, path: url.pathname, user: state.user?.id,
            body: route.request().postData() ? route.request().postDataJSON() : null });
          if (method === 'GET') {
            const result = state.read ? await state.read() : { json: structuredClone(state.status) };
            return reply(result.json, result.status);
          }
          if (url.pathname.endsWith('/challenge')) {
            if (state.generate) {
              const result = await state.generate();
              return reply(result.json, result.status);
            }
            state.status.challenge = challenge();
            return reply({ id: challengeId, code: 'AbCd1234_EfGh5678-IjKl90', expiresAt: state.status.challenge.expiresAt }, 201);
          }
          if (method === 'DELETE') {
            state.status = unbound();
            return route.fulfill({ status: 204 }).catch(() => {});
          }
        }
        if (url.pathname === '/api/qq-binding' || url.pathname.startsWith('/api/qq-binding/')) {
          const body = route.request().postData() ? route.request().postDataJSON() : null;
          state.officialCalls.push({ method, path: url.pathname, user: state.user?.id, body });
          if (method === 'GET') {
            const result = state.officialRead ? await state.officialRead() : { json: structuredClone(state.officialStatus) };
            return reply(result.json, result.status);
          }
          if (method === 'POST' && url.pathname.endsWith('/challenge')) {
            state.officialStatus.challenge = { id: officialChallengeId, expiresAt: challenge().expiresAt,
              received: false, senderName: null };
            return reply({ id: officialChallengeId, code: 'ABCD1234', expiresAt: challenge().expiresAt }, 201);
          }
          if (method === 'POST' && url.pathname.endsWith('/confirm')) {
            if (!state.officialStatus.challenge?.received || body?.challengeId !== officialChallengeId) {
              return reply({ error: '群内验证尚未完成。' }, 409);
            }
            state.officialStatus = { enabled: true, binding: { boundAt }, challenge: null };
            return reply({ binding: { boundAt } });
          }
          if (method === 'DELETE' && url.pathname === '/api/qq-binding') {
            state.officialStatus = unbound();
            return route.fulfill({ status: 204 }).catch(() => {});
          }
        }
        state.errors.push(`Unexpected API: ${method} ${url.pathname}`);
        return reply({}, 404);
      });
      return { page, context, state,
        async open(name = '绑定HUY2') {
          await page.goto(origin, { waitUntil: 'networkidle' });
          await selectBinding(page, name);
          await page.getByRole('dialog', { name, exact: true }).waitFor();
        },
        async select(name = '绑定HUY2') { await selectBinding(page, name); },
        async close() { await context.close(); assert.deepEqual(state.errors, []); },
      };
    }

    await t.test('robot help explains each binding without selecting it and keeps keyboard selection available', async () => {
      const f = await fixture();
      try {
        await f.page.goto(origin, { waitUntil: 'networkidle' });
        const trigger = f.page.getByRole('button', { name: '绑定QQ', exact: true });
        await trigger.click();
        await f.page.clock.runFor(200);
        const huy2Help = f.page.locator('[data-binding-help="huy2"]');
        const dailyHelp = f.page.locator('[data-binding-help="daily"]');
        assert.equal(await huy2Help.count(), 1, 'HUY2 has a question mark for its own explanation');
        assert.equal(await dailyHelp.count(), 1, 'the official assistant has a separate question mark');
        const tooltip = f.page.locator('[data-slot="tooltip-content"]:not([data-state="closed"]):visible');

        await huy2Help.hover();
        await f.page.clock.runFor(400);
        await tooltip.waitFor();
        assert.match(await tooltip.innerText(), /群聊或私聊[\s\S]*二维码[\s\S]*私聊/);
        assert.match(await tooltip.innerText(), /无需回网页确认/);
        await screenshot(f.page, 'huy2-help-desktop.png');
        await huy2Help.click();
        await f.page.clock.runFor(200);
        await tooltip.waitFor();
        await f.page.getByRole('menu').waitFor();
        assert.equal(await f.page.getByRole('dialog').count(), 0, 'clicking help does not open a binding dialog');
        assert.deepEqual(f.state.calls, []);
        assert.deepEqual(f.state.officialCalls, []);

        await dailyHelp.hover();
        await f.page.clock.runFor(400);
        await tooltip.waitFor();
        assert.match(await tooltip.innerText(), /二维码准备好[\s\S]*任务结束[\s\S]*群里\s*@你/);
        assert.match(await tooltip.innerText(), /网页[\s\S]*确认绑定/);
        await screenshot(f.page, 'daily-help-desktop.png');
        await dailyHelp.click();
        await f.page.clock.runFor(200);
        await tooltip.waitFor();
        assert.equal(await f.page.getByRole('dialog').count(), 0);
        assert.deepEqual(f.state.calls, []);
        assert.deepEqual(f.state.officialCalls, []);

        await f.page.getByRole('menuitem', { name: '绑定HUY的日常小助手', exact: true }).click();
        const official = f.page.getByRole('dialog', { name: '绑定HUY的日常小助手', exact: true });
        await official.getByText('尚未绑定 QQ 群提醒', { exact: true }).waitFor();
        await f.page.keyboard.press('Escape');
        await f.page.clock.runFor(200);
        await official.waitFor({ state: 'hidden' });

        await f.page.mouse.move(0, 0);
        await trigger.focus();
        await f.page.keyboard.press('ArrowDown');
        await f.page.clock.runFor(400);
        const digitalItem = f.page.getByRole('menuitem', { name: '绑定HUY2', exact: true });
        assert.equal(await digitalItem.evaluate(element => element === document.activeElement), true);
        await tooltip.waitFor();
        assert.match(await tooltip.innerText(), /无需回网页确认/);
        await f.page.keyboard.press('ArrowDown');
        await f.page.clock.runFor(400);
        assert.equal(await f.page.getByRole('menuitem', { name: '绑定HUY的日常小助手', exact: true })
          .evaluate(element => element === document.activeElement), true);
        assert.match(await tooltip.innerText(), /网页[\s\S]*确认绑定/);
        await f.page.keyboard.press('ArrowUp');
        await f.page.clock.runFor(200);
        assert.equal(await digitalItem.evaluate(element => element === document.activeElement), true);
        await f.page.keyboard.press('Enter');
        await f.page.clock.runFor(200);
        await f.page.getByRole('dialog', { name: '绑定HUY2', exact: true }).getByText('尚未绑定 QQ', { exact: true }).waitFor();
        assert.deepEqual(f.state.calls.map(call => [call.method, call.path]), [['GET', '/api/qq-number-binding']]);
        assert.deepEqual(f.state.officialCalls.map(call => [call.method, call.path]), [['GET', '/api/qq-binding']]);
      } finally { await f.close(); }
    });

    await t.test('touch question marks reveal readable help inside a 390px viewport without binding', async () => {
      const f = await fixture(390, user, true);
      try {
        await f.page.goto(origin, { waitUntil: 'networkidle' });
        await openNavigation(f.page);
        await f.page.getByRole('button', { name: '绑定QQ', exact: true }).tap();
        await f.page.clock.runFor(200);
        for (const [robot, explanation] of [['huy2', /无需回网页确认/], ['daily', /网页[\s\S]*确认绑定/]]) {
          const help = f.page.locator(`[data-binding-help="${robot}"]`);
          assert.equal(await help.count(), 1, 'each binding has a touch help target');
          await help.tap();
          await f.page.clock.runFor(400);
          const tooltip = f.page.locator('[data-slot="tooltip-content"]:not([data-state="closed"]):visible');
          await tooltip.waitFor();
          assert.match(await tooltip.innerText(), explanation);
          await assertFitsViewport(tooltip);
          await screenshot(f.page, `${robot}-help-mobile-390.png`);
          await f.page.getByRole('menu').waitFor();
          assert.equal(await f.page.getByRole('dialog', { name: /绑定/ }).count(), 0);
          assert.deepEqual(f.state.calls, []);
          assert.deepEqual(f.state.officialCalls, []);
        }
        await f.page.getByRole('menuitem', { name: '绑定HUY的日常小助手', exact: true }).tap();
        await f.page.getByRole('dialog', { name: '绑定HUY的日常小助手', exact: true })
          .getByText('尚未绑定 QQ 群提醒', { exact: true }).waitFor();
        assert.deepEqual(f.state.calls, []);
        assert.deepEqual(f.state.officialCalls.map(call => [call.method, call.path]), [['GET', '/api/qq-binding']]);
      } finally { await f.close(); }
    });

    await t.test('robot menu separates both bindings and restores focus without mobile overflow', async () => {
      const f = await fixture(390);
      try {
        await f.page.goto(origin, { waitUntil: 'networkidle' });
        await openNavigation(f.page);
        const trigger = f.page.getByRole('button', { name: '绑定QQ', exact: true });
        await trigger.waitFor();
        assert.equal(await trigger.count(), 1);
        await trigger.click();
        await f.page.clock.runFor(200);
        const menu = f.page.getByRole('menu');
        await menu.waitFor();
        assert.equal(await menu.getByRole('menuitem').count(), 2);
        await menu.getByRole('menuitem', { name: '绑定HUY2', exact: true }).waitFor();
        await menu.getByRole('menuitem', { name: '绑定HUY的日常小助手', exact: true }).waitFor();
        assert.deepEqual(f.state.calls, []);
        assert.deepEqual(f.state.officialCalls, [], 'opening the menu does not load either binding');
        await assertFitsViewport(menu);
        await screenshot(f.page, 'menu-mobile-390.png');
        await f.page.keyboard.press('Escape');
        await f.page.clock.runFor(200);
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await trigger.evaluate(element => element === document.activeElement), true);

        await f.select();
        const digital = f.page.getByRole('dialog', { name: '绑定HUY2', exact: true });
        await digital.getByText('尚未绑定 QQ', { exact: true }).waitFor();
        await assertFitsViewport(digital);
        await screenshot(f.page, 'huy2-mobile-390.png');
        assert.deepEqual(f.state.calls.map(call => [call.method, call.path]), [['GET', '/api/qq-number-binding']]);
        assert.deepEqual(f.state.officialCalls, []);
        await f.page.keyboard.press('Escape');
        await f.page.clock.runFor(200);
        await digital.waitFor({ state: 'hidden' });
        assert.equal(await trigger.evaluate(element => element === document.activeElement), true);

        await f.select('绑定HUY的日常小助手');
        const official = f.page.getByRole('dialog', { name: '绑定HUY的日常小助手', exact: true });
        await official.getByText('尚未绑定 QQ 群提醒', { exact: true }).waitFor();
        await assertFitsViewport(official);
        await screenshot(f.page, 'official-mobile-390.png');
        assert.deepEqual(f.state.officialCalls.map(call => [call.method, call.path]), [['GET', '/api/qq-binding']]);
        assert.equal(f.state.calls.length, 1, 'opening the official dialog does not read the digital binding');
        await f.page.keyboard.press('Escape');
        await f.page.clock.runFor(200);
        await official.waitFor({ state: 'hidden' });
        assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
        const reads = f.state.calls.length + f.state.officialCalls.length;
        await f.page.clock.fastForward(30_000);
        assert.equal(f.state.calls.length + f.state.officialCalls.length, reads);
        assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      } finally { await f.close(); }
    });

    await t.test('signed out visitors have no robot binding entry or binding requests', async () => {
      const f = await fixture(390, null);
      try {
        await f.page.goto(origin, { waitUntil: 'networkidle' });
        await f.page.getByRole('button', { name: '登录 / 注册', exact: true }).waitFor();
        await openNavigation(f.page);
        assert.equal(await f.page.getByRole('button', { name: '绑定QQ', exact: true }).count(), 0);
        assert.deepEqual(f.state.calls, []);
        assert.deepEqual(f.state.officialCalls, []);
      } finally { await f.close(); }
    });

    await t.test('official assistant keeps group verification separate from explicit web confirmation and unbind', async () => {
      const f = await fixture(390);
      try {
        await f.open('绑定HUY的日常小助手');
        await f.page.getByText('尚未绑定 QQ 群提醒', { exact: true }).waitFor();
        await f.page.getByRole('button', { name: '生成绑定码', exact: true }).click();
        await f.page.locator('code').getByText('绑定 ABCD1234', { exact: true }).waitFor();
        await f.page.getByText('等待群内验证', { exact: true }).waitFor();
        const confirm = f.page.getByRole('button', { name: '确认绑定', exact: true });
        assert.equal(await confirm.isDisabled(), true);
        assert.equal(f.state.officialCalls.filter(call => call.path.endsWith('/confirm')).length, 0);
        await f.page.getByRole('button', { name: '复制命令', exact: true }).click();
        assert.equal(await f.page.evaluate(() => navigator.clipboard.readText()), '绑定 ABCD1234');

        f.state.officialStatus.challenge = { ...f.state.officialStatus.challenge, received: true, senderName: '测试群成员' };
        await f.page.clock.fastForward(3_000);
        await f.page.getByText('等待网页确认', { exact: true }).waitFor();
        await f.page.getByText('测试群成员', { exact: true }).waitFor();
        assert.equal(await confirm.isEnabled(), true);
        assert.equal(f.state.officialCalls.filter(call => call.path.endsWith('/confirm')).length, 0,
          'receiving a group message does not bind until the user confirms');
        assert.equal(await f.page.getByText('已绑定 QQ 群提醒', { exact: true }).count(), 0);
        await confirm.click();
        await f.page.getByText('绑定成功', { exact: true }).waitFor();
        await f.page.getByText('已绑定 QQ 群提醒', { exact: true }).waitFor();
        assert.equal(await f.page.locator('code').count(), 0);
        await f.page.getByRole('button', { name: '解除绑定', exact: true }).click();
        await f.page.getByText('尚未绑定 QQ 群提醒', { exact: true }).waitFor();
        assert.deepEqual(f.state.officialCalls.filter(call => call.method !== 'GET').map(call => [call.method, call.path, call.body]), [
          ['POST', '/api/qq-binding/challenge', {}],
          ['POST', '/api/qq-binding/confirm', { challengeId: officialChallengeId }],
          ['DELETE', '/api/qq-binding', null],
        ]);
        assert.deepEqual(f.state.calls, [], 'official binding never calls the digital binding API');
        await f.page.keyboard.press('Escape');
        await f.page.clock.runFor(200);
        await f.page.getByRole('dialog', { name: '绑定HUY的日常小助手' }).waitFor({ state: 'hidden' });
        const officialReads = f.state.officialCalls.length;
        await f.select();
        await f.page.getByText('尚未绑定 QQ', { exact: true }).waitFor();
        assert.equal(f.state.officialCalls.length, officialReads);
        assert.deepEqual(f.state.calls.map(call => [call.method, call.path]), [['GET', '/api/qq-number-binding']]);
      } finally { await f.close(); }
    });

    await t.test('unconfigured bot gives a clear inactive state without issuing mutations or polling', async () => {
      const f = await fixture();
      try {
        f.state.status = { enabled: false, binding: null, challenge: null };
        await f.page.goto(origin, { waitUntil: 'networkidle' });
        assert.deepEqual(f.state.calls, [], 'binding is loaded only when its dialog opens');
        await f.select();
        await f.page.getByText('暂未开启 QQ 机器人绑定', { exact: true }).waitFor();
        assert.equal(await f.page.getByRole('button', { name: /生成绑定码/ }).count(), 0);
        await f.page.clock.fastForward(30_000);
        assert.equal(f.state.calls.length, 1);
      } finally { await f.close(); }
    });

    await t.test('replacement keeps old QQ until automatic redemption, copies command and unbinds', async () => {
      const f = await fixture(390);
      try {
        f.state.status.binding = { qq: '123456789', boundAt };
        await f.open();
        await f.page.getByText('已绑定 QQ：123456789', { exact: true }).waitFor();
        await f.page.getByRole('button', { name: '重新绑定', exact: true }).click();
        await f.page.locator('code').waitFor();
        await f.page.getByText('新绑定成功前，原绑定继续生效。', { exact: true }).waitFor();
        assert.equal(await f.page.getByRole('button', { name: '确认绑定', exact: true }).count(), 0);
        await f.page.getByText('当前机器人（QQ：3470367045）', { exact: true }).waitFor();
        await f.page.getByRole('button', { name: '复制命令', exact: true }).click();
        assert.equal(await f.page.evaluate(() => navigator.clipboard.readText()), '绑定 AbCd1234_EfGh5678-IjKl90');
        await f.page.getByText('在 QQ 群输入 @，从列表中选择当前机器人（QQ：3470367045）。', { exact: true }).waitFor();
        if (process.env.QQ_BINDING_SCREENSHOT_DIR) {
          await mkdir(process.env.QQ_BINDING_SCREENSHOT_DIR, { recursive: true });
          await f.page.screenshot({ animations: 'disabled', path: path.join(process.env.QQ_BINDING_SCREENSHOT_DIR, 'qq-binding-mobile-390.png') });
        }
        f.state.status = { enabled: true, binding: { qq: '987654321', boundAt: new Date(now).toISOString() }, challenge: null };
        await f.page.clock.fastForward(3_000);
        await f.page.getByText('绑定成功', { exact: true }).waitFor();
        await f.page.getByText('已绑定 QQ：987654321', { exact: true }).waitFor();
        assert.equal(await f.page.locator('code').count(), 0);
        await f.page.getByRole('button', { name: '解除绑定', exact: true }).click();
        await f.page.getByText('尚未绑定 QQ', { exact: true }).waitFor();
        assert.deepEqual(f.state.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]), [
          ['POST', '/api/qq-number-binding/challenge'], ['DELETE', '/api/qq-number-binding'],
        ]);
        const layout = await f.page.getByRole('dialog').evaluate(element => ({ left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right, width: innerWidth }));
        assert.ok(layout.left >= 0 && layout.right <= layout.width);
      } finally { await f.close(); }
    });

    await t.test('restored challenge hides missing code and expiry stops polling', async () => {
      const f = await fixture();
      try {
        f.state.status.challenge = challenge(4_000);
        await f.open();
        await f.page.getByText(/请发送此前保存的命令/).waitFor();
        assert.equal(await f.page.getByRole('button', { name: '确认绑定', exact: true }).count(), 0);
        assert.equal(await f.page.getByRole('button', { name: '复制命令', exact: true }).count(), 0);
        await f.page.clock.fastForward(6_000);
        await f.page.getByText('绑定码已过期，请重新生成。', { exact: true }).waitFor();
        const reads = f.state.calls.length;
        await f.page.clock.fastForward(30_000);
        assert.equal(f.state.calls.length, reads);
      } finally { await f.close(); }
    });

    await t.test('redemption after the last live poll is observed once at expiry', async () => {
      const f = await fixture();
      try {
        // Keep this boundary case independent of navigation and menu animation time.
        await f.page.goto(origin, { waitUntil: 'networkidle' });
        await f.page.getByRole('button', { name: '绑定QQ', exact: true }).waitFor();
        await f.page.clock.pauseAt(new Date(now + 60_000));
        f.state.status.challenge = challenge(64_000);
        await f.select();
        await f.page.getByText('等待机器人完成绑定', { exact: true }).waitFor();
        await f.page.clock.fastForward(2_500);
        await waitFor(() => f.state.calls.length === 2, 'last live poll started');
        await f.page.waitForTimeout(50);
        await f.page.clock.fastForward(1_000);
        f.state.status = { enabled: true, binding: { qq: '987654321', boundAt: new Date(now + 3_500).toISOString() }, challenge: null };
        await f.page.clock.fastForward(1_500);
        await f.page.getByText('绑定成功', { exact: true }).waitFor();
        await f.page.getByText('已绑定 QQ：987654321', { exact: true }).waitFor();
        assert.equal(f.state.calls.length, 3, 'one terminal status read observes the committed binding');
        await f.page.clock.fastForward(30_000);
        assert.equal(f.state.calls.length, 3, 'terminal read does not restart expired polling');
      } finally { await f.close(); }
    });

    await t.test('another page regenerating code removes the obsolete command without reporting success', async () => {
      const f = await fixture();
      try {
        await f.open();
        await f.page.getByRole('button', { name: '生成绑定码', exact: true }).click();
        await f.page.locator('code').waitFor();
        f.state.status.challenge = { ...challenge(), id: replacementChallengeId };
        await f.page.clock.fastForward(3_000);
        await f.page.getByText(/请发送此前保存的命令/).waitFor();
        assert.equal(await f.page.locator('code').count(), 0);
        assert.equal(await f.page.getByText('绑定成功', { exact: true }).count(), 0);
      } finally { await f.close(); }
    });

    await t.test('closing and switching accounts abort old requests and discard their late responses', async () => {
      const f = await fixture();
      const oldRead = deferred(), oldCode = deferred();
      try {
        f.state.read = () => oldRead.promise;
        await f.open();
        await waitFor(() => f.state.calls.length === 1, 'first binding read started');
        await f.page.keyboard.press('Escape');
        await f.page.getByRole('dialog').waitFor({ state: 'hidden' });
        f.state.read = null;
        await f.select();
        await f.page.getByText('尚未绑定 QQ', { exact: true }).waitFor();
        oldRead.resolve({ json: { enabled: true, binding: { qq: '123456789', boundAt }, challenge: null } });
        await f.page.waitForTimeout(100);
        assert.equal(await f.page.getByText('已绑定 QQ：123456789', { exact: true }).count(), 0);
        f.state.generate = () => oldCode.promise;
        await f.page.getByRole('button', { name: '生成绑定码', exact: true }).click();
        await waitFor(() => f.state.calls.some(call => call.method === 'POST'), 'old challenge request started');
        f.state.user = secondUser;
        await f.page.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'naruto-login:auth-changed', newValue: 'another-account' })));
        await f.page.getByRole('dialog').waitFor({ state: 'hidden' });
        await f.select();
        await f.page.getByText('尚未绑定 QQ', { exact: true }).waitFor();
        oldCode.resolve({ status: 201, json: { id: challengeId, code: 'Old12345_AbCd6789-EfGh01', expiresAt: challenge().expiresAt } });
        await f.page.waitForTimeout(100);
        assert.equal(await f.page.getByText(/Old12345_AbCd6789-EfGh01/).count(), 0);
        assert.equal(await f.page.getByRole('button', { name: '生成绑定码', exact: true }).isEnabled(), true);
        await f.page.keyboard.press('Escape');
        const calls = f.state.calls.length;
        await f.page.clock.fastForward(30_000);
        assert.equal(f.state.calls.length, calls);
      } finally { oldRead.resolve({ json: unbound() }); oldCode.resolve({ json: {} }); await f.close(); }
    });

    await t.test('requests time out, mutations stay single, and unauthorized responses return to login', async () => {
      const f = await fixture();
      const hanging = deferred();
      try {
        f.state.read = () => hanging.promise;
        await f.open();
        await waitFor(() => f.state.calls.length === 1, 'read started');
        await f.page.clock.fastForward(11_000);
        await f.page.getByRole('alert').getByText(/超时/).waitFor();
        f.state.read = null;
        await f.page.getByRole('button', { name: '重试', exact: true }).click();
        await f.page.getByText('尚未绑定 QQ', { exact: true }).waitFor();
        f.state.generate = () => hanging.promise;
        const generate = f.page.getByRole('button', { name: '生成绑定码', exact: true });
        await generate.click();
        assert.equal(await generate.isDisabled(), true);
        await f.page.evaluate(() => document.querySelectorAll('button').forEach(button => {
          if (button.textContent.includes('生成绑定码')) { button.click(); button.click(); }
        }));
        assert.equal(f.state.calls.filter(call => call.method === 'POST').length, 1);
        await f.page.keyboard.press('Escape');
        f.state.read = async () => ({ status: 401, json: { error: '登录已过期' } });
        await f.select();
        await f.page.getByRole('dialog').waitFor({ state: 'hidden' });
        await f.page.getByRole('button', { name: '登录 / 注册', exact: true }).waitFor();
        assert.equal(await f.page.getByRole('button', { name: '绑定QQ', exact: true }).count(), 0);
      } finally { hanging.resolve({ json: unbound() }); await f.close(); }
    });
  } finally {
    await browser?.close();
    await server.close();
    await rmdir(envDir);
  }
});
