// Run with: node --test tests/frontend-main-task.integration.mjs
// Optional existing browser dependencies: PLAYWRIGHT_MODULE and PLAYWRIGHT_CHROMIUM_EXECUTABLE.
// Every API is mocked. Vite has an empty env directory and never starts the backend.
import assert from 'node:assert/strict';
import { closeDrawer, drawerTrigger, expectLockedOptions, openDrawer, taskDrawer } from './fixtures/task-workspace.mjs';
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

const user = { id: 'main-task-user', username: '主任务测试用户', isAdmin: false };
const sessionId = '11111111-1111-4111-8111-111111111111';
const revisionId = '22222222-2222-4222-8222-222222222222';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7nwAAAAASUVORK5CYII=', 'base64');
const weeklyOptions = { equipmentStamina: true, secretRealmMode: 'all', mainTask: 'arena_weekly' };
const raidOptions = { ...weeklyOptions, mainTask: 'team_raid', teamRaidMode: 'ten_tails' };
const raid = page => page.getByRole('tab', { name: '团队副本', exact: true });
const daily = page => page.getByRole('tab', { name: '日常任务', exact: true });
const weekly = page => page.getByRole('tab', { name: '决斗场周胜', exact: true });
const isSelected = async tab => (await tab.getAttribute('aria-selected')) === 'true';
const weeklyPanel = page => page.getByRole('tabpanel', { name: '决斗场周胜', exact: true });
const generate = page => page.getByRole('button', { name: '获取授权二维码', exact: true });
const equipment = page => page.locator('input[aria-labelledby="equipment-stamina-label"]');
const secretRealm = page => page.getByRole('button', { name: '秘境探险', exact: true });
const loginCalls = state => state.calls.filter(call => call.path.startsWith('/api/login-sessions'));
const posts = state => loginCalls(state).filter(call => call.method === 'POST');
function session(status = 'qr_ready', userOptions) {
  return { id: sessionId, status, createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), simulation: true,
    showGetButton: false, pollAfterMs: 500, ...(userOptions ? { userOptions } : {}) };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function waitFor(predicate, message, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function selectTask(page, task) {
  const tab = { daily, arena_weekly: weekly, team_raid: raid }[task](page);
  await tab.click();
  assert.equal(await isSelected(tab), true);
}
async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  assert.ok(size.document <= size.viewport + 1 && size.body <= size.viewport + 1,
    `Page must fit the viewport: ${JSON.stringify(size)}`);
}
async function assertPortraitOnlyHero(page) {
  assert.equal(await page.locator('#welcome-title, #mobile-welcome-title, .village-hero-copy').count(), 0,
    'The old hero headline, platform label and explanation have been removed');
  assert.doesNotMatch(await page.locator('body').innerText(), /上号，\s*清日常。|上场，\s*拿下周胜。/);
  const portrait = page.locator('.konan-img:visible');
  assert.equal(await portrait.count(), 1, 'The current viewport must keep one visible character portrait');
  assert.equal(await portrait.isVisible(), true);
  const bounds = await portrait.boundingBox();
  assert.ok(bounds && bounds.width >= 64 && bounds.height >= 96, 'The retained portrait must have a usable visible size');
  await portrait.evaluate(image => image.decode());
  assert.equal(await portrait.evaluate(image => image.naturalWidth > 0), true);
}
async function assertTaskPanelLinks(page) {
  const tabs = page.getByRole('tablist', { name: '主任务', exact: true }).getByRole('tab');
  for (const tab of await tabs.all()) {
    const controlledId = await tab.getAttribute('aria-controls');
    assert.ok(controlledId, 'Every task tab references its task panel');
    assert.equal(await page.evaluate(id => !!document.getElementById(id), controlledId), true,
      'An inactive task tab must not reference a missing panel');
  }
  const selected = page.getByRole('tab', { selected: true });
  const panel = page.getByRole('tabpanel');
  assert.equal(await panel.getAttribute('id'), await selected.getAttribute('aria-controls'));
  assert.equal(await panel.getAttribute('aria-labelledby'), await selected.getAttribute('id'));
}

test('main task selection preserves task options and session ownership', { skip: unavailable || false, timeout: 180_000 }, async t => {
  const { createServer } = await import(pathToFileURL(frontendRequire.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(frontendRequire.resolve('@vitejs/plugin-react')).href);
  const { default: tailwindcss } = await import(pathToFileURL(frontendRequire.resolve('@tailwindcss/vite')).href);
  const emptyEnv = await mkdtemp(path.join(os.tmpdir(), 'naruto-main-task-env-'));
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

    async function fixture(options = {}, authenticated = true) {
      const context = await browser.newContext(options);
      const state = { user: authenticated ? user : null, calls: [], errors: [],
        active: () => ({ session: null, showGetButton: true }),
        submit: request => session('queued', request.postDataJSON().userOptions),
        detail: () => session('qr_ready', weeklyOptions),
        refresh: () => ({ ...session('qr_ready', weeklyOptions), qrRevision: revisionId }),
        latest: () => ({ task: null, run: null }), history: () => ({ items: [] }),
        events: (taskId, url) => ({ task: { ...session('qr_ready', weeklyOptions), id: taskId },
          run: { taskId, status: 'waiting_scan', updatedAt: new Date().toISOString(), startedAt: null, finishedAt: null },
          logs: [], nextCursor: url.searchParams.get('after') || '0-0', hasMore: false, truncated: false }) };
      context.on('page', page => page.on('pageerror', error => state.errors.push(error.message)));
      await context.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        state.calls.push({ path: url.pathname, method: request.method(),
          body: request.method() === 'POST' ? request.postDataJSON() : null });
        let body;
        if (url.pathname === '/api/health') body = { ok: true, environment: 'test' };
        else if (url.pathname === '/api/achievements') body = { totalRequests: 0 };
        else if (url.pathname === '/api/auth/me') body = { user: state.user };
        else if (url.pathname === '/api/auth/login') {
          state.user = user;
          body = { user };
        } else if (url.pathname === '/api/login-sessions/active') body = await state.active(request);
        else if (url.pathname === '/api/login-sessions' && request.method() === 'POST') body = await state.submit(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}/refresh`) body = await state.refresh(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}`) body = await state.detail(request);
        else if (url.pathname === `/api/login-sessions/${sessionId}/qr`) {
          return route.fulfill({ status: 200, contentType: 'image/png', body: png }).catch(() => {});
        } else if (url.pathname === '/api/task-runs/latest') {
          body = await state.latest();
          if (!('run' in body)) body.run = body.task ? (await state.events(body.task.id, new URL(`${origin}/events?after=0-0`))).run : null;
        }
        else if (url.pathname === '/api/task-runs/history') body = await state.history();
        else if (/^\/api\/task-runs\/[^/]+\/events$/.test(url.pathname)) body = await state.events(url.pathname.split('/')[3], url);
        else {
          state.errors.push(`Unexpected mocked API: ${request.method()} ${url.pathname}`);
          return route.fulfill({ status: 404, json: {} });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      return { context, page, state,
        async open() { await page.goto(origin, { waitUntil: 'networkidle' }); await daily(page).waitFor(); },
        async close() { await context.close(); assert.deepEqual(state.errors, []); } };
    }

    await t.test('guests can preview all three tasks at desktop, 390px and 320px without creating a session', async () => {
      for (const width of [1280, 390, 320]) {
        const f = await fixture({ viewport: { width, height: 844 }, hasTouch: width < 640 }, false);
        try {
          await f.open();
          const tablist = f.page.getByRole('tablist', { name: '主任务', exact: true });
          assert.equal(await tablist.getAttribute('data-slot'), 'tabs-list', 'The task choices use shadcn Tabs');
          assert.equal(await tablist.getByRole('tab').count(), 3);
          assert.equal(await daily(f.page).getAttribute('data-slot'), 'tabs-trigger');
          assert.equal(await isSelected(daily(f.page)), true, 'An absent mainTask keeps the daily default');
          assert.equal(await weekly(f.page).isEnabled(), true);
          await assertTaskPanelLinks(f.page);
          await assertPortraitOnlyHero(f.page);
          await assertNoHorizontalOverflow(f.page);

          await daily(f.page).focus();
          await f.page.keyboard.press('ArrowRight');
          await waitFor(() => weekly(f.page).evaluate(tab => tab === document.activeElement), 'Arrow navigation focuses the weekly tab');
          assert.equal(await isSelected(daily(f.page)), true, 'Arrow navigation changes focus without activating a task');
          await f.page.keyboard.press('Enter');
          assert.equal(await isSelected(weekly(f.page)), true, 'Enter activates the focused task');
          await f.page.keyboard.press('ArrowLeft');
          await waitFor(() => daily(f.page).evaluate(tab => tab === document.activeElement), 'Arrow navigation focuses the daily tab');
          assert.equal(await isSelected(weekly(f.page)), true);
          await f.page.keyboard.press('Space');
          assert.equal(await isSelected(daily(f.page)), true, 'Space also activates the focused task');

          async function screenshotTask(task) {
            if (!process.env.MAIN_TASK_SCREENSHOT_DIR || width === 320) return;
            const screenshot = path.resolve(process.env.MAIN_TASK_SCREENSHOT_DIR, `${task}-${width}.png`);
            await mkdir(path.dirname(screenshot), { recursive: true });
            await f.page.evaluate(async () => {
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
              await document.fonts.ready;
              await Promise.all([...document.images].map(image => image.decode().catch(() => {})));
              await Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity)
                .map(animation => animation.finished.catch(() => {})));
              window.scrollTo(0, 0);
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
            await f.page.screenshot({ path: screenshot });
            t.diagnostic(`Task screenshot: ${screenshot}`);
          }
          await screenshotTask('daily');
          await selectTask(f.page, 'arena_weekly');
          await weeklyPanel(f.page).waitFor();
          await assertTaskPanelLinks(f.page);
          assert.equal(await equipment(f.page).isVisible(), false);
          assert.equal(await secretRealm(f.page).isVisible(), false);
          await assertPortraitOnlyHero(f.page);
          await assertNoHorizontalOverflow(f.page);
          await screenshotTask('arena-weekly');
          await selectTask(f.page, 'team_raid');
          await assertTaskPanelLinks(f.page);
          await assertNoHorizontalOverflow(f.page);
          await f.page.getByRole('tabpanel', { name: '团队副本' }).getByText(/十尾人柱力/).waitFor();
          await screenshotTask('team-raid-guest');
          await selectTask(f.page, 'daily');
          assert.equal(await weeklyPanel(f.page).isVisible(), false);
          await assertNoHorizontalOverflow(f.page);
          assert.deepEqual(loginCalls(f.state), [], 'Task previews must not read, submit or refresh QR sessions');
        } finally { await f.close(); }
      }
    });

    await t.test('窄屏导航、任务触控区域和小南通知保持分离，抽屉可用键盘关闭', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
      try {
        f.state.user = { ...user, username: '长用户名用来检查手机端账号菜单是否挤出页面' };
        await f.page.addInitScript(() => {
          Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
        });
        await f.open();
        const { page } = f;
        await page.evaluate(() => document.fonts.ready);
        const nav = page.getByRole('button', { name: '打开导航菜单' });
        const help = page.getByRole('button', { name: '使用帮助' });
        for (const width of [320, 360, 390, 430, 768]) {
          await page.setViewportSize({ width, height: 844 });
          await assertNoHorizontalOverflow(page);
          assert.equal(await help.isVisible(), false);
          const layout = await page.evaluate(() => {
            const rect = selector => document.querySelector(selector).getBoundingClientRect();
            const brand = rect('.village-brand'), account = rect('.mobile-account-trigger'), menu = rect('.nav-toggle');
            const panel = rect('.workbench'), figure = rect('.konan-img'), notice = rect('.konan-bubble');
            const targets = [...document.querySelectorAll('.nav-toggle, .mobile-account-trigger, .main-task-trigger, .login-channel-trigger, .equipment-options, .login-action, .task-sheet-toggle, .bubble-group')];
            return {
              row: document.querySelector('.village-brand').scrollWidth <= brand.width + 1 &&
                brand.right <= account.left && account.right <= menu.left && brand.top < account.bottom && brand.bottom > account.top,
              clear: panel.bottom <= Math.min(notice.top, figure.top) && figure.left >= 0 && notice.right <= innerWidth,
              fits: targets.every(node => node.getBoundingClientRect().height >= 44 && node.scrollWidth <= node.clientWidth + 1),
              bottom: notice.bottom,
            };
          });
          assert.ok(layout.row && layout.clear && layout.fits, `${width}px: ${JSON.stringify(layout)}`);
          if (width === 390) assert.ok(layout.bottom <= 844, '日常任务和群号应同时出现在首屏');
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('button', { name: '复制 QQ 群号 993904975' }).tap();
        await page.getByText('已复制', { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => window.copied), '993904975');
        assert.ok(await page.locator('.copy-confirmation').evaluate(el =>
          el.getBoundingClientRect().bottom <= document.querySelector('.bubble-message').getBoundingClientRect().top));
        await drawerTrigger(page).tap();
        const grip = await page.getByRole('button', { name: '关闭任务进度，可下滑关闭' }).boundingBox();
        assert.ok(grip && grip.height >= 44);
        await page.mouse.move(grip.x + grip.width / 2, grip.y + 10);
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2, grip.y + 140, { steps: 8 });
        await page.mouse.up();
        await taskDrawer(page).waitFor({ state: 'hidden' });
        await nav.tap();
        await help.tap();
        const confirm = page.getByRole('button', { name: '我知道了' });
        await confirm.tap({ trial: true });
        const box = await confirm.evaluate(button => ({
          width: button.clientWidth, content: button.scrollWidth, height: button.getBoundingClientRect().height,
        }));
        assert.ok(box.width >= box.content && box.height >= 44, JSON.stringify(box));
        await confirm.tap();
        await help.waitFor();
        await page.keyboard.press('Escape');
        await page.locator('.nav-drawer').waitFor({ state: 'hidden' });
        assert.equal(posts(f.state).length, 0);
      } finally { await f.close(); }
    });

    await t.test('桌面鼠标只移动木叶背景，减少动态效果时停用视差', async () => {
      const f = await fixture({ viewport: { width: 1440, height: 900 } });
      try {
        await f.open();
        const scene = f.page.locator('.backdrop-layer--bg');
        await f.page.locator('.workbench-wrap').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
        const x = async () => (await scene.boundingBox()).x;
        const start = await x();
        const button = await generate(f.page).boundingBox();
        await f.page.mouse.move(1400, 450);
        await waitFor(async () => await x() < start - 4, '木叶村原图应随鼠标轻微移动');
        assert.deepEqual(await generate(f.page).boundingBox(), button);
        await f.page.emulateMedia({ reducedMotion: 'reduce' });
        await f.page.mouse.move(30, 80);
        assert.equal(await scene.evaluate(el => getComputedStyle(el).transform), 'none');
      } finally { await f.close(); }
    });

    async function assertNoButterflyMessage(portrait) {
      assert.equal(await portrait.locator('.konan-whisper, .konan-whisper-region').count(), 0);
      assert.doesNotMatch(await portrait.textContent(), /纸蝶振翅，风正吹向光明的火影岩|以纸为翼，守护这份不凋的和平之花|微风已至，愿你的木叶之行如愿以偿/);
    }

    await t.test('the portrait stays still while fingertip butterflies and background bursts work separately', async () => {
      const f = await fixture({ reducedMotion: 'no-preference' }, false);
      try {
        await f.page.clock.install();
        await f.open();
        const portrait = f.page.getByRole('region', { name: '小南立绘', exact: true });
        const burst = f.page.locator('.burst-layer');
        const character = portrait.locator('.konan-img');
        const before = await character.boundingBox();
        await character.click();
        assert.equal(await portrait.locator('.konan-dodge').count(), 0);
        assert.equal(await burst.count(), 0);
        const butterfly = portrait.getByRole('button', { name: /纸蝶/ });
        await butterfly.press('Enter');
        const flight = portrait.locator('svg.konan-flock');
        await flight.waitFor({ state: 'attached' });
        assert.equal(await flight.locator('.konan-flight').count(), 7);
        assert.deepEqual(await character.boundingBox(), before);
        assert.equal(await burst.count(), 0);
        await assertNoButterflyMessage(portrait);
        await f.page.mouse.click(580, 440);
        await burst.waitFor({ state: 'attached' });
        assert.equal(await burst.locator('.burst-shuriken').count(), 12);
        assert.deepEqual(loginCalls(f.state), []);
      } finally { await f.close(); }
    });

    await t.test('touching the portrait with reduced motion keeps the QR and static registration notice', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: 'reduce' });
      try {
        await f.open();
        await generate(f.page).click();
        const qrDialog = f.page.locator('.qr-auth-dialog');
        const qr = qrDialog.locator('img[src^="blob:"]');
        await qr.waitFor();
        const imageUrl = await qr.getAttribute('src');
        await f.page.keyboard.press('Escape');
        await qrDialog.waitFor({ state: 'hidden' });
        const portrait = f.page.getByRole('region', { name: '小南立绘', exact: true });
        await portrait.getByRole('button', { name: /纸蝶/ }).tap();
        await portrait.locator('.konan-trick[data-effect="glow"]').waitFor({ state: 'attached' });
        await assertNoButterflyMessage(portrait);
        assert.equal(await f.page.locator('.konan-flock, .burst-layer, .konan-dodge, .chakra-canvas').count(), 0);
        assert.equal(await portrait.getByRole('note', { name: '注册须知', exact: true }).isVisible(), true);
        assert.equal(await f.page.getByRole('dialog').count(), 0);
        await f.page.getByRole('button', { name: '查看授权二维码', exact: true }).tap();
        await qr.waitFor();
        assert.equal(await qr.getAttribute('src'), imageUrl);
        assert.equal(await f.page.getByRole('button', { name: '刷新二维码', exact: true }).isEnabled(), true);
        assert.equal(posts(f.state).length, 1);
      } finally { await f.close(); }
    });

    await t.test('live panel contains only the log box and tabs work at desktop, tablet and mobile widths', async () => {
      for (const width of [1280, 768, 390]) {
        const f = await fixture({ viewport: { width, height: 844 }, reducedMotion: 'reduce' });
        try {
          await f.open();
          const trigger = drawerTrigger(f.page);
          assert.equal(await taskDrawer(f.page).isVisible(), false);
          await trigger.focus();
          await f.page.keyboard.press('Enter');
          const drawer = taskDrawer(f.page);
          const terminal = drawer.getByRole('tab', { name: '实时终端日志', exact: true });
          const history = drawer.getByRole('tab', { name: '历史任务清单', exact: true });
          assert.equal(await isSelected(terminal), true);
          assert.equal(f.state.calls.some(call => call.path === '/api/task-runs/history'), false);
          const livePanel = drawer.getByRole('tabpanel', { name: '实时终端日志', exact: true });
          const log = livePanel.getByRole('log', { name: '任务执行日志', exact: true });
          await log.getByText('当前没有实时日志。', { exact: true }).waitFor({ timeout: 2_000 });
          assert.deepEqual(await livePanel.evaluate(panel => [...panel.children].map(child => child.getAttribute('role'))), ['log']);
          await assertNoHorizontalOverflow(f.page);
          await terminal.press('ArrowRight');
          await history.and(f.page.locator(':focus')).waitFor();
          await history.press('Enter');
          assert.equal(await isSelected(history), true);
          await drawer.getByRole('tabpanel', { name: '历史任务清单', exact: true }).waitFor();
          assert.equal(await log.isVisible(), false);
          await closeDrawer(f.page);
          await waitFor(() => trigger.evaluate(button => button === document.activeElement), 'Closing the drawer returns focus to its trigger');
          if (width === 1280) {
            const headerTrigger = f.page.getByRole('button', { name: '打开任务记录', exact: true });
            await headerTrigger.press('Enter');
            await drawer.waitFor();
            assert.equal(await isSelected(terminal), true);
            await closeDrawer(f.page);
            await waitFor(() => headerTrigger.evaluate(button => button === document.activeElement), 'Focus should return to the header when opened there');
          }
          assert.equal(posts(f.state).length, 0);
        } finally { await f.close(); }
      }
    });

    await t.test('authenticated switching preserves daily selections and does not request a QR', async () => {
      const f = await fixture();
      try {
        await f.open();
        await equipment(f.page).uncheck();
        await secretRealm(f.page).click();
        await f.page.getByRole('menuitemradio', { name: '仅刷一次', exact: true }).click();
        await selectTask(f.page, 'arena_weekly');
        await weeklyPanel(f.page).waitFor();
        assert.equal(await equipment(f.page).isVisible(), false);
        assert.equal(await secretRealm(f.page).isVisible(), false);
        await selectTask(f.page, 'team_raid');
        assert.equal(await equipment(f.page).count(), 0);
        assert.equal(await secretRealm(f.page).count(), 0);
        await selectTask(f.page, 'daily');
        assert.equal(await equipment(f.page).isChecked(), false);
        assert.equal(await secretRealm(f.page).getByText('仅刷一次', { exact: true }).count(), 1);
        assert.deepEqual(loginCalls(f.state), []);
      } finally { await f.close(); }
    });

    for (const includesCurrent of [true, false]) await t.test(`history ${includesCurrent ? 'with a stale current entry' : 'without a current entry'} keeps one live task card`, async () => {
      const f = await fixture();
      try {
        const createdAt = '2026-10-04T08:30:00.000Z';
        const items = [
          [sessionId, 'completed', 'android_qq', 20, '已完成', 100],
          [revisionId, 'running_daily', 'ios_wechat', 5, '进行中', 25],
          ['33333333-3333-4333-8333-333333333333', 'failed', 'android_wechat', 8, '未完成', 40],
        ];
        const records = items.map(([id, status, loginType, actionIndex]) => ({
          task: { id, createdAt, expiresAt: createdAt, status: 'expired', userOptions: weeklyOptions, loginType },
          run: { taskId: id, status, updatedAt: createdAt, startedAt: createdAt,
            finishedAt: status === 'running_daily' ? null : createdAt, actionIndex, actionTotal: 20 },
        }));
        const current = records[1];
        let actionIndex = 5;
        const live = () => ({ task: current.task, run: { ...current.run, actionIndex } });
        f.state.latest = live;
        f.state.events = (_id, url) => ({ ...live(), logs: url.searchParams.get('after') === '0-0' ? [
          { id: '1-0', time: createdAt, level: 'INFO', message: '正在执行周胜任务' },
        ] : [], nextCursor: '1-0', hasMore: false, truncated: false });
        f.state.history = () => ({ items: includesCurrent
          ? [records[0], { task: current.task, run: { ...current.run, actionIndex: 1 } }, records[2]]
          : [records[0], records[2]] });
        const reads = () => f.state.calls.filter(call => call.path === '/api/task-runs/history');
        await f.open();
        assert.equal(reads().length, 0);
        await drawerTrigger(f.page).click();
        const drawer = taskDrawer(f.page);
        const log = drawer.getByRole('log', { name: '任务执行日志', exact: true });
        await log.getByText('正在执行周胜任务', { exact: true }).waitFor();
        assert.equal(reads().length, 0);
        const historyTab = drawer.getByRole('tab', { name: '历史任务清单', exact: true });
        await historyTab.click();
        for (const [id, , , , label, percent] of items) {
          const record = drawer.locator(`.task-record-card[data-task-id="${id}"]`);
          await record.getByText(label, { exact: true }).waitFor();
          assert.equal(await record.getByRole('progressbar').getAttribute('aria-valuenow'), String(percent));
          assert.equal(await record.locator('time').getAttribute('datetime'), createdAt);
          assert.equal(await record.getByText(id, { exact: true }).isVisible(), true);
        }
        const running = drawer.locator(`.task-record-card[data-task-id="${revisionId}"]`);
        assert.equal(await running.getByText('iOS 微信区', { exact: true }).isVisible(), true);
        assert.equal(await running.getByText('动作 5 / 20', { exact: true }).isVisible(), true);
        assert.equal(await drawer.locator('.task-record-card').count(), 3);
        actionIndex = 9;
        await running.getByText('动作 9 / 20', { exact: true }).waitFor();
        assert.equal(await running.getByRole('progressbar').getAttribute('aria-valuenow'), '45');
        await running.press('Enter');
        await log.getByText('正在执行周胜任务', { exact: true }).waitFor();
        const terminalTab = drawer.getByRole('tab', { name: '实时终端日志', exact: true });
        assert.equal(await isSelected(terminalTab), true);
        await terminalTab.and(f.page.locator(':focus')).waitFor();
        await historyTab.click();
        await running.getByText('动作 9 / 20', { exact: true }).waitFor();
        assert.equal(reads().length, 1);
        assert.deepEqual(loginCalls(f.state), []);
      } finally { await f.close(); }
    });

    await t.test('logging in preserves the guest weekly choice and submits it only after the task button', async () => {
      const f = await fixture({}, false);
      try {
        await f.open();
        await selectTask(f.page, 'arena_weekly');
        await f.page.getByRole('button', { name: '登录 / 注册', exact: true }).click();
        const dialog = f.page.getByRole('dialog');
        await dialog.getByRole('textbox', { name: '用户名', exact: true }).fill('task_test');
        await dialog.getByLabel('密码', { exact: true }).fill('task_password');
        await dialog.getByRole('button', { name: '登录', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await f.page.getByTitle(user.username, { exact: true }).waitFor();
        await generate(f.page).waitFor();
        assert.equal(await isSelected(weekly(f.page)), true);
        assert.deepEqual(loginCalls(f.state), [], 'Account login must not implicitly submit the chosen task');
        await generate(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        await f.page.keyboard.press('Escape');
        assert.equal(posts(f.state).length, 1);
        assert.equal(posts(f.state)[0].body.userOptions.mainTask, 'arena_weekly');
        assert.equal(await isSelected(weekly(f.page)), true);
      } finally { await f.close(); }
    });

    await t.test('四档皆为正式挑战，修罗注明用券，切走再返回保留副本且不提前提交', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' }, false);
      try {
        await f.open();
        await selectTask(f.page, 'team_raid');
        await f.page.getByRole('button', { name: '登录 / 注册', exact: true }).click();
        const dialog = f.page.getByRole('dialog');
        await dialog.getByRole('textbox', { name: '用户名', exact: true }).fill('task_test');
        await dialog.getByLabel('密码', { exact: true }).fill('task_password');
        await dialog.getByRole('button', { name: '登录', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await generate(f.page).waitFor();
        assert.equal(await isSelected(raid(f.page)), true);
        const panel = f.page.getByRole('tabpanel', { name: '团队副本', exact: true });
        assert.equal(await panel.getByRole('radio').count(), 4);
        assert.equal(await panel.getByRole('radio', { name: '十尾人柱力' }).isChecked(), true);
        const instructions = await panel.innerText();
        const help = panel.locator('#team-raid-help');
        assert.match(await help.innerText(), /需达到 150 级.*未开放时跳过.*不改打其他副本/);
        assert.match(instructions, /只匹配进房.*失败后重新匹配.*不重复扣券/);
        assert.doesNotMatch(instructions, /秘境探险|自动刷取装备|建队|创建队伍/);
        assert.equal(await f.page.getByText(/识别到拉客广告立即退队.*久等不开团自动换房/).count(), 1);
        assert.deepEqual(loginCalls(f.state), []);

        async function checkLayout(state, width) {
          await f.page.setViewportSize({ width, height: 844 });
          // Let layout and the tab underline's ResizeObserver settle after switching breakpoints.
          await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await assertNoHorizontalOverflow(f.page);
          const menu = f.page.locator('.main-task-navigation');
          assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
          assert.ok(await menu.evaluate(el => {
            const tabs = [...el.querySelectorAll('[role=tab], .main-task-locked')].map(tab => tab.getBoundingClientRect());
            return tabs.every((rect, i) => !i || rect.left >= tabs[i - 1].right);
          }), 'Task tabs must not overlap the active-task label');
          if (process.env.MAIN_TASK_SCREENSHOT_DIR) {
            const dir = process.env.MAIN_TASK_SCREENSHOT_DIR;
            await mkdir(dir, { recursive: true });
            await f.page.screenshot({ path: path.join(dir, `team-raid-${state}-${width}.png`), animations: 'disabled' });
          }
        }
        for (const width of [1280, 1024, 820, 390, 320]) await checkLayout('ready', width);
        const option = name => panel.getByRole('radio', { name, exact: true });
        await option('忍界大战').check();
        assert.match(await help.innerText(), /需达到 130 级/);
        assert.equal(await panel.getByRole('radio').count(), 4);
        assert.doesNotMatch(await panel.innerText(), /普通/);
        assert.match(await panel.innerText(), /仅匹配 12 人修罗/);
        assert.match(await help.innerText(), /首次开启消耗 1 张挑战券/);
        assert.doesNotMatch(await panel.innerText(), /练习|不消耗挑战券/);
        for (const width of [320, 390, 820, 1280]) await checkLayout('shura', width);
        await option('尾兽战场').check();
        assert.match(await help.innerText(), /需达到 140 级/);
        assert.match(await panel.innerText(), /仅匹配 12 人修罗/);
        await selectTask(f.page, 'daily');
        await selectTask(f.page, 'arena_weekly');
        await selectTask(f.page, 'team_raid');
        assert.equal(await option('尾兽战场').isChecked(), true);
        assert.match(await help.innerText(), /首次开启消耗 1 张挑战券/);
        await option('轮墓边狱').check();
        assert.match(await help.innerText(), /需达到 160 级/);
        assert.doesNotMatch(await panel.innerText(), /仅匹配 12 人修罗/);
        assert.match(await panel.innerText(), /首次开启消耗 1 张挑战券/);
        await option('十尾人柱力').check();
        assert.deepEqual(loginCalls(f.state), []);
        const task = session('qr_ready', raidOptions);
        let status = 'waiting_scan';
        let actionIndex = 1;
        f.state.detail = () => task;
        f.state.events = (taskId, url) => {
          const now = new Date().toISOString();
          const after = url.searchParams.get('after') || '0-0';
          const logs = actionIndex === 0 && after === '0-0' ? [{ id: '1-0', level: 'INFO', time: now,
            actionIndex: 0, actionTotal: 5, message: '十尾人柱力第 1/2 次重试，重新匹配进房' }] : [];
          return { task, run: { taskId, status, updatedAt: now, startedAt: status === 'running_daily' ? now : null,
            finishedAt: null, actionIndex, actionTotal: 5 }, logs, nextCursor: logs[0]?.id ?? after, hasMore: false, truncated: false };
        };
        await generate(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        assert.deepEqual(posts(f.state)[0].body.userOptions, raidOptions);
        await f.page.keyboard.press('Escape');
        status = 'running_daily';
        f.state.latest = () => ({ task });
        await f.page.reload();
        await expectLockedOptions(f.page, '团队副本', '十尾人柱力');
        assert.equal(await isSelected(raid(f.page)), true);
        assert.equal(await f.page.locator('.main-task-list [role=tab]:disabled').count(), 3);
        assert.equal(posts(f.state).length, 1);
        const progress = f.page.locator('.workbench-status');
        await progress.getByText(/十尾人柱力.*组队匹配/).waitFor();
        actionIndex = 0;
        await progress.getByText(/十尾人柱力.*第 1\/2 次重试.*准备挑战/).waitFor();
        actionIndex = 4;
        await progress.getByText(/十尾人柱力.*第 1\/2 次重试.*第三阶段/).waitFor();
        for (const width of [320, 390, 820, 1024, 1280]) await checkLayout('running', width);
        // 缩窄的第一帧也要看，等动画播完会漏掉下划线越过标签栏的问题。
        await f.page.emulateMedia({ reducedMotion: 'no-preference' });
        await f.page.setViewportSize({ width: 320, height: 844 });
        assert.ok(await f.page.locator('.main-task-list').evaluate(async list => {
          const indicator = list.querySelector('.workbench-tab-ink');
          for (let i = 0; i < 5; i++) {
            const ink = indicator.getBoundingClientRect();
            if (ink.width <= 0 || ink.right > list.getBoundingClientRect().right + 1) return false;
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
          return true;
        }), 'Active tab ink must stay inside the tab list while resizing');
        assert.equal(posts(f.state).length, 1, 'A retry must not post a new QR request');
      } finally { await f.close(); }
    });

    await t.test('旧页面保存的无券申请不会在刷新后自动变成正式挑战', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      try {
        await f.page.addInitScript(({ id, requestId, options }) => {
          localStorage.setItem(`naruto-login:pending:${id}`, JSON.stringify({
            requestId, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
            userOptions: options, loginType: 'android_qq',
          }));
        }, { id: user.id, requestId: revisionId, options: { ...raidOptions, teamRaidMode: 'tailed_beasts' } });
        await f.open();
        await generate(f.page).waitFor();
        assert.equal(posts(f.state).length, 0);
        await selectTask(f.page, 'team_raid');
        await f.page.getByRole('radio', { name: '尾兽战场' }).check();
        assert.match(await f.page.locator('#team-raid-help').innerText(), /首次开启消耗 1 张挑战券/);
        await generate(f.page).click();
        await waitFor(() => posts(f.state).length === 1, '只提交新的申请');
        const request = posts(f.state)[0].body;
        assert.notEqual(request.requestId, revisionId);
        assert.deepEqual(request.userOptions, { ...raidOptions, teamRaidMode: 'tailed_beasts', teamRaidRulesVersion: 2 });
      } finally { await f.close(); }
    });

    await t.test('旧练习结果保留原标签，查看新规则不提交，确认后才申请正式挑战', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      try {
        const now = new Date().toISOString();
        const options = { ...raidOptions, teamRaidMode: 'tailed_beasts' };
        const task = { ...session('expired', options), expiresAt: new Date(Date.now() - 60_000).toISOString() };
        const run = { taskId: task.id, status: 'running_daily', updatedAt: now,
          startedAt: now, finishedAt: null, actionIndex: 4, actionTotal: 5 };
        f.state.latest = () => ({ task, run });
        f.state.events = () => ({ task, run, logs: [], nextCursor: '0-0', hasMore: false, truncated: false });
        await f.open();
        await f.page.locator('.workbench-status').getByText(/尾兽战场.*修罗练习/).waitFor();
        Object.assign(run, { status: 'completed', actionIndex: 5, finishedAt: new Date().toISOString() });
        await f.page.locator('.task-result-meta').filter({ hasText: /尾兽战场.*修罗练习/ }).waitFor();
        const plan = await f.page.locator('.next-run-config').innerText();
        assert.match(plan, /尾兽战场.*修罗/);
        assert.doesNotMatch(plan, /练习/);
        assert.match(plan, /首次开启消耗 1 张挑战券/);
        await f.page.getByRole('button', { name: '查看正式挑战规则' }).click();
        await f.page.getByRole('radio', { name: '尾兽战场' }).waitFor();
        assert.match(await f.page.locator('#team-raid-help').innerText(), /首次开启消耗 1 张挑战券/);
        assert.equal(posts(f.state).length, 0);
        await assertNoHorizontalOverflow(f.page);
        await f.page.getByRole('button', { name: '申请修罗正式挑战' }).click();
        await waitFor(() => posts(f.state).length === 1, '明确申请后才提交');
        assert.deepEqual(posts(f.state)[0].body.userOptions, { ...options, teamRaidRulesVersion: 2 });
      } finally { await f.close(); }
    });

    for (const [name, teamRaidMode] of [
      ['忍界大战', 'shinobi_war'], ['尾兽战场', 'tailed_beasts'], ['轮墓边狱', 'limbo'],
    ]) await t.test(`${name}申请和刷新页面后保留所选副本`, async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      try {
        await f.open();
        await selectTask(f.page, 'team_raid');
        const panel = f.page.getByRole('tabpanel', { name: '团队副本' });
        await panel.getByRole('radio', { name, exact: true }).check();
        const options = { ...raidOptions, teamRaidMode, ...(teamRaidMode === 'limbo' ? {} : { teamRaidRulesVersion: 2 }) };
        const task = session('qr_ready', options);
        let status = 'waiting_scan';
        f.state.detail = () => task;
        f.state.events = taskId => ({ task, run: { taskId, status, updatedAt: new Date().toISOString(),
          startedAt: status === 'running_daily' ? new Date().toISOString() : null, finishedAt: null,
          actionIndex: name === '忍界大战' ? 5 : 4, actionTotal: name === '忍界大战' ? 6 : 5 },
          logs: [], nextCursor: '0-0', hasMore: false, truncated: false });
        await generate(f.page).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        assert.deepEqual(posts(f.state)[0].body.userOptions, options);
        await f.page.keyboard.press('Escape');
        status = 'running_daily';
        f.state.latest = () => ({ task });
        await f.page.reload();
        const stage = name === '忍界大战' ? '第四阶段' : '第三阶段';
        const mode = teamRaidMode === 'limbo' ? '' : '修罗';
        await f.page.locator('.workbench-status').getByText(new RegExp(name + '.*' + mode + '.*' + stage)).waitFor();
        await expectLockedOptions(f.page, '团队副本', name);
        assert.equal(posts(f.state).length, 1);
        await assertNoHorizontalOverflow(f.page);
      } finally { await f.close(); }
    });

    for (const [teamRaidMode, message, hint] of [
      ['ten_tails', '十尾人柱力未确认有剩余挑战券，跳过', /未能确认有剩余挑战券/],
      ['ten_tails', '您有正在进行的团本，脚本无法自动完成本次任务。请等待团本结束后再申请。', /您有正在进行的团本，脚本无法自动完成本次任务。请等待团本结束后再申请/],
      ['ten_tails', '十尾人柱力未达到开放等级，跳过本次团本。请确认角色已达 150 级并已解锁该副本', /「十尾人柱力」需要 150 级。游戏提示角色等级不足，本次未消耗挑战券/],
      ['ten_tails', '十尾人柱力未在列表中显示，跳过本次团本。请确认角色已达 150 级并已解锁该副本', /列表中未显示「十尾人柱力」.*150 级.*未消耗挑战券/],
      ['limbo', '轮墓边狱未在列表中显示，跳过本次团本。请确认角色已达 160 级并已解锁该副本', /列表中未显示「轮墓边狱」.*160 级.*未消耗挑战券/],
    ]) await t.test(`团本结果和历史都标为已跳过，并提示原因「${message}」`, async () => {
      const mobile = teamRaidMode === 'limbo' || message.includes('未达到开放等级') || message.includes('正在进行的团本');
      const f = await fixture(mobile ? { viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' } : {});
      try {
        const now = new Date().toISOString();
        const task = { ...session('expired', { ...raidOptions, teamRaidMode }), expiresAt: new Date(Date.now() - 60_000).toISOString() };
        const run = { taskId: task.id, status: 'running_daily', updatedAt: now,
          startedAt: now, finishedAt: null, actionIndex: 0, actionTotal: 5 };
        f.state.latest = () => ({ task, run });
        f.state.events = (_id, url) => {
          const after = url.searchParams.get('after') || '0-0';
          const logs = !run.raidAlreadyRunning && run.status === 'completed' && after === '0-0' ? [{ id: '1-0', time: run.finishedAt,
            level: 'INFO', actionIndex: 0, actionTotal: 5, message }] : [];
          return { task, run, logs, nextCursor: logs[0]?.id ?? after, hasMore: false, truncated: false };
        };
        f.state.history = () => ({ items: [{ task, run }] });
        await f.open();
        const preparing = teamRaidMode === 'limbo' ? /轮墓边狱.*准备挑战/ : /十尾人柱力.*准备挑战/;
        await f.page.locator('.workbench-status').getByText(preparing).waitFor();
        if (message.includes('正在进行的团本')) run.raidAlreadyRunning = true;
        run.status = 'completed';
        run.finishedAt = new Date().toISOString();
        await f.page.getByRole('heading', { name: '本次团本已跳过' }).waitFor();
        assert.equal(await f.page.locator('.task-result').getAttribute('data-tone'), 'partial');
        await f.page.locator('.task-result-detail').filter({ hasText: hint }).waitFor();
        await assertNoHorizontalOverflow(f.page);
        if (mobile && process.env.MAIN_TASK_SCREENSHOT_DIR) {
          const dir = process.env.MAIN_TASK_SCREENSHOT_DIR;
          await mkdir(dir, { recursive: true });
          const screen = run.raidAlreadyRunning ? 'existing' : teamRaidMode;
          await f.page.screenshot({ path: path.join(dir, `team-raid-skip-${screen}.png`), fullPage: true, animations: 'disabled' });
        }
        const drawer = await openDrawer(f.page);
        await drawer.getByRole('tab', { name: '历史任务清单' }).click();
        const card = drawer.locator('.task-record-card').first();
        await card.getByText('已跳过', { exact: true }).waitFor();
        if (run.raidAlreadyRunning) await card.getByText('已有团本进行中', { exact: true }).waitFor();
        assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuetext'), '已跳过');
        assert.equal(posts(f.state).length, 0);
      } finally { await f.close(); }
    });

    await t.test('团本登录遇到节日选择时，结果和历史提示玩家先在游戏内处理', async () => {
      const f = await fixture({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
      try {
        const now = new Date().toISOString();
        const task = session('qr_ready', raidOptions);
        const run = { taskId: task.id, status: 'finishing_login', updatedAt: now,
          authorizedAt: now, startedAt: null, finishedAt: null };
        f.state.latest = () => ({ task, run });
        f.state.events = () => ({ task, run, logs: [], nextCursor: '0-0', hasMore: false, truncated: false });
        f.state.history = () => ({ items: [{ task, run }] });
        await f.open();
        await f.page.locator('.workbench-status').getByText(/正在进入游戏/).first().waitFor();
        Object.assign(run, { status: 'failed', finishedAt: new Date().toISOString(), errorCode: 'raid_login_choice' });
        const hint = /圣诞袜.*未代选.*游戏内完成选择/;
        await f.page.locator('.task-result-detail').filter({ hasText: hint }).waitFor();
        await assertNoHorizontalOverflow(f.page);
        if (process.env.MAIN_TASK_SCREENSHOT_DIR) {
          const dir = process.env.MAIN_TASK_SCREENSHOT_DIR;
          await mkdir(dir, { recursive: true });
          await f.page.screenshot({ path: path.join(dir, 'team-raid-choice.png'), fullPage: true, animations: 'disabled' });
        }
        const drawer = await openDrawer(f.page);
        await drawer.getByRole('tab', { name: '历史任务清单' }).click();
        await drawer.locator('.task-record-card').filter({ hasText: hint }).waitFor();
        assert.equal(posts(f.state).length, 0);
      } finally { await f.close(); }
    });

    await t.test('weekly choice locks during submission and scanning, then survives automatic recovery and QR refresh', async () => {
      const f = await fixture();
      const gate = deferred();
      try {
        f.state.active = async () => { await gate.promise; return { session: null, showGetButton: true }; };
        await f.open();
        await selectTask(f.page, 'arena_weekly');
        await generate(f.page).click();
        await waitFor(() => loginCalls(f.state).length === 1, 'Submission should first check the active session');
        const qrDialog = f.page.getByRole('dialog', { name: '扫码授权登录', exact: true });
        await qrDialog.getByRole('button', { name: '关闭', exact: true }).waitFor();
        assert.equal(await qrDialog.getByRole('img', { name: /登录二维码/ }).count(), 0);
        assert.equal(await f.page.locator('[role=tab][data-slot=tabs-trigger]:disabled').count(), 3);
        assert.equal(await f.page.locator('#run-options').isVisible(), true);
        assert.equal(await f.page.locator('#run-options button').first().isDisabled(), true);
        gate.resolve();
        await f.page.locator('img[src^="blob:"]').waitFor();
        assert.deepEqual(posts(f.state)[0].body.userOptions, weeklyOptions);
        await f.page.keyboard.press('Escape');
        assert.equal(await daily(f.page).isDisabled(), true);
        assert.equal(await weekly(f.page).isDisabled(), true);
        f.state.active = () => ({ session: session('qr_ready', weeklyOptions), showGetButton: false });
        f.state.latest = () => ({ task: session('qr_ready', weeklyOptions) });
        const beforeReload = posts(f.state).length;
        await f.page.reload({ waitUntil: 'networkidle' });
        assert.equal(posts(f.state).length, beforeReload, 'Reload restores the QR without creating another task');
        assert.equal(await isSelected(weekly(f.page)), true);
        assert.equal(await daily(f.page).isDisabled(), true);
        await f.page.getByRole('button', { name: '查看授权二维码', exact: true }).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        await f.page.getByRole('button', { name: '刷新二维码', exact: true }).click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        assert.equal(posts(f.state).length, 2, 'Recovery reuses the existing session');
        assert.equal(posts(f.state)[1].path, `/api/login-sessions/${sessionId}/refresh`);
        assert.deepEqual(posts(f.state)[1].body, {}, 'Refresh reuses saved server options');
        await f.page.keyboard.press('Escape');
        assert.equal(await isSelected(weekly(f.page)), true);
        assert.equal(await weekly(f.page).isDisabled(), true);
        await weeklyPanel(f.page).waitFor();
      } finally { gate.resolve(); await f.close(); }
    });

    await t.test('reload restores weekly execution without reading QR; completion enables the next task', async () => {
      const f = await fixture();
      try {
        const task = { ...session('expired', weeklyOptions), id: revisionId, expiresAt: new Date(Date.now() - 60_000).toISOString() };
        let status = 'running_daily'; // Existing worker status remains compatible with the selected main task.
        f.state.latest = () => ({ task });
        f.state.events = (taskId, url) => {
          const now = new Date().toISOString();
          if (taskId !== task.id) return { task: session('queued', posts(f.state)[0].body.userOptions),
            run: { taskId, status: 'queued', updatedAt: now, startedAt: null, finishedAt: null },
            logs: [], nextCursor: '0-0', hasMore: false, truncated: false };
          return { task, run: { taskId, status, updatedAt: now, startedAt: now,
            finishedAt: status === 'completed' ? now : null }, logs: [],
            nextCursor: url.searchParams.get('after') || '0-0', hasMore: false, truncated: false };
        };
        await f.open();
        await waitFor(() => isSelected(weekly(f.page)), 'Running weekly selection should be recovered');
        assert.equal(await daily(f.page).isDisabled(), true);
        assert.equal(await weekly(f.page).isDisabled(), true);
        await weeklyPanel(f.page).waitFor();
        assert.deepEqual(loginCalls(f.state), []);
        await f.page.reload({ waitUntil: 'networkidle' });
        await waitFor(() => isSelected(weekly(f.page)), 'Reload should keep the running task selection');
        assert.equal(await weekly(f.page).isDisabled(), true);
        assert.deepEqual(loginCalls(f.state), []);
        status = 'completed';
        await waitFor(() => daily(f.page).isEnabled(), 'Completed execution should allow configuring the next task');
        const card = f.page.locator('.login-card');
        const rerun = card.getByRole('button', { name: '再次运行', exact: true });
        const edit = card.getByRole('button', { name: '修改配置', exact: true });
        const result = card.locator('.task-result');
        await result.getByRole('heading', { name: '任务已完成', exact: true }).waitFor();
        assert.equal(await card.getByRole('button', { name: '账号归属', exact: true }).isVisible(), false);
        await edit.press('Enter');
        await selectTask(f.page, 'daily');
        assert.equal(await equipment(f.page).isVisible(), true);
        assert.equal(await weeklyPanel(f.page).isVisible(), false);
        const channel = f.page.getByRole('button', { name: '账号归属', exact: true });
        await channel.click();
        await f.page.getByRole('menuitemradio', { name: 'iOS 微信区', exact: true }).click();
        await equipment(f.page).uncheck();
        await secretRealm(f.page).click();
        await f.page.getByRole('menuitemradio', { name: '仅刷一次', exact: true }).click();
        assert.match(await result.innerText(), /决斗场周胜.*安卓 QQ 区/);
        assert.deepEqual(loginCalls(f.state), [], 'Editing the next task never starts it implicitly');
        const gate = deferred();
        f.state.active = async () => { await gate.promise; return { session: null, showGetButton: true }; };
        try {
          await rerun.click();
          await waitFor(() => loginCalls(f.state).length === 1, 'A new request first checks for an active session');
          await f.page.getByRole('dialog', { name: '扫码授权登录', exact: true }).getByRole('button', { name: '关闭', exact: true }).click();
          await rerun.waitFor({ state: 'hidden' });
          assert.equal(await card.getByText('任务已完成', { exact: true }).count(), 0);
          assert.equal(await card.getByRole('button', { name: '本次申请详情', exact: true }).count(), 0);
          assert.equal(await card.getByText(task.id, { exact: true }).count(), 0);
          assert.equal(await card.getByRole('button', { name: '刷新二维码', exact: true }).count(), 0);
          const drawer = await openDrawer(f.page);
          await drawer.getByRole('log').getByText('当前没有实时日志。', { exact: true }).waitFor();
          assert.equal(await drawer.getByText(task.id, { exact: true }).count(), 0);
          await closeDrawer(f.page);
        } finally { gate.resolve(); }
        await waitFor(() => posts(f.state).length === 1, 'One new task should be submitted');
        assert.equal(posts(f.state)[0].body.loginType, 'ios_wechat');
        assert.deepEqual(posts(f.state)[0].body.userOptions, { mainTask: 'daily', equipmentStamina: false, secretRealmMode: 'once' });
      } finally { await f.close(); }
    });

    for (const status of ['completed', 'failed', 'running_daily']) {
      await t.test(`restored QQ ${status} history only locks task selection while execution is active`, async () => {
        const f = await fixture();
        try {
          const now = new Date().toISOString();
          const task = { ...session('expired', { equipmentStamina: true, secretRealmMode: 'all', mainTask: 'daily' }),
            loginType: 'android_qq', expiresAt: new Date(Date.now() - 60_000).toISOString() };
          const active = status === 'running_daily';
          const historyMessage = `QQ 历史任务记录 ${status}`;
          f.state.latest = () => ({ task });
          f.state.events = (taskId, url) => {
            const after = url.searchParams.get('after') || '0-0';
            return { task, run: { taskId, status, updatedAt: now, startedAt: now,
              authorizedAt: now, scanCapturedAt: now, finishedAt: active ? null : now,
              actionIndex: status === 'completed' ? 40 : 20, actionTotal: 40,
              ...(status === 'failed' ? { errorCode: 'daily_failed' } : {}) },
            logs: after === '0-0' ? [{ id: '1-0', time: now, level: 'INFO', message: historyMessage }] : [],
            nextCursor: '1-0', hasMore: false, truncated: false };
          };
          await f.open();
          if (status === 'completed') {
            await waitFor(() => generate(f.page).isEnabled(), 'A previous success should allow the next task');
            const drawer = await openDrawer(f.page);
            await drawer.getByRole('log').getByText('当前没有实时日志。', { exact: true }).waitFor();
            assert.equal(await drawer.getByText(historyMessage, { exact: true }).count(), 0);
            return;
          }
          await openDrawer(f.page);
          await f.page.getByRole('log', { name: '任务执行日志', exact: true }).getByText(historyMessage, { exact: true }).waitFor();
          await closeDrawer(f.page);
          assert.equal(await isSelected(daily(f.page)), true);
          assert.equal(await weekly(f.page).isEnabled(), !active,
            'A captured scan in completed or failed history must not lock the next task selection');
          assert.equal(await daily(f.page).isEnabled(), !active);
          assert.equal(await f.page.getByText('任务进行中', { exact: true }).count(), active ? 1 : 0);
          if (!active) {
            await selectTask(f.page, 'arena_weekly');
            await weeklyPanel(f.page).waitFor();
            assert.equal(await f.page.locator('.login-shell').getAttribute('data-main-task'), 'arena_weekly');
            await openDrawer(f.page);
            assert.equal(await f.page.getByRole('log', { name: '任务执行日志', exact: true })
              .getByText(historyMessage, { exact: true }).isVisible(), true, 'Switching the next task preserves execution history');
            const drawer = taskDrawer(f.page);
            await drawer.getByRole('tab', { name: '历史任务清单', exact: true }).click();
            await drawer.locator(`[data-task-id="${sessionId}"]`).waitFor();
          }
          assert.deepEqual(loginCalls(f.state), [], 'Restoring history and switching tasks must not create or recover a login session');
        } finally { await f.close(); }
      });
    }

    await t.test('reload preserves a newer unconfirmed weekly intent over failed daily history', async () => {
      const f = await fixture();
      const gate = deferred();
      try {
        let submissions = 0;
        f.state.submit = async request => {
          if (++submissions === 1) await gate.promise;
          return session('queued', request.postDataJSON().userOptions);
        };
        await f.open();
        await selectTask(f.page, 'arena_weekly');
        const channel = f.page.getByRole('button', { name: '账号归属', exact: true });
        await channel.click();
        await f.page.getByRole('menuitemradio', { name: 'iOS 微信区', exact: true }).click();
        await generate(f.page).click();
        await waitFor(() => posts(f.state).length === 1, 'The first submitted request should remain unconfirmed');
        const intent = await f.page.evaluate(userId => JSON.parse(localStorage.getItem(`naruto-login:pending:${userId}`)), user.id);
        assert.equal(intent.userOptions.mainTask, 'arena_weekly');
        const beforeReload = posts(f.state).length;
        const previous = { ...session('failed'), id: revisionId, loginType: 'android_qq',
          createdAt: new Date(intent.createdAt - 60_000).toISOString() };
        const oldRun = { taskId: revisionId, status: 'failed', updatedAt: previous.createdAt,
          startedAt: previous.createdAt, finishedAt: previous.createdAt };
        f.state.latest = () => ({ task: previous, run: oldRun });
        const events = f.state.events;
        f.state.events = (taskId, url) => taskId === revisionId ? { task: previous, run: oldRun,
          logs: [], nextCursor: '0-0', hasMore: false, truncated: false } : events(taskId, url);
        await f.page.reload({ waitUntil: 'networkidle' });
        const resume = f.page.getByRole('button', { name: '继续本次申请', exact: true });
        await resume.waitFor();
        assert.equal(await f.page.getByRole('button', { name: '再次运行', exact: true }).count(), 0);
        assert.equal(await isSelected(weekly(f.page)), true);
        assert.equal(await weekly(f.page).isDisabled(), true, 'An unconfirmed saved intent cannot change task type');
        assert.equal(posts(f.state).length, beforeReload, 'Restoration must not resubmit an unconfirmed intent');
        await expectLockedOptions(f.page, '决斗场周胜', 'iOS 微信区');
        await resume.click();
        await f.page.locator('img[src^="blob:"]').waitFor();
        assert.equal(posts(f.state).length, 2);
        for (const post of posts(f.state)) {
          assert.equal(post.body.requestId, intent.requestId);
          assert.equal(post.body.loginType, 'ios_wechat');
          assert.equal(post.body.userOptions.mainTask, 'arena_weekly');
        }
      } finally { gate.resolve(); await f.close(); }
    });
  } finally {
    await browser?.close();
    await server.close();
    await rmdir(emptyEnv);
  }
});
