// Browser regression checks with isolated Vite and mocked APIs; no project credentials are loaded.
// Use existing PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM_EXECUTABLE if Playwright is not installed locally.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

const admin = { id: '10000000-0000-4000-8000-000000000001', username: '管理员账号', isAdmin: true, isInvalid: false,
  createdAt: '2026-10-08T00:00:00.000Z', applicationStatus: null };
const user = { ...admin, id: '10000000-0000-4000-8000-000000000002', username: 'Naruto_01', isAdmin: false };
const task = { id: '20000000-0000-4000-8000-000000000001', username: user.username, mainTask: 'daily',
  requestedAt: '2026-10-08T00:00:00.000Z', scannedAt: '2026-10-08T00:02:00.000Z', completedAt: '2026-10-08T00:30:00.000Z', status: 'completed' };

test('administrator menu, scan history and user CRUD', { skip: skip || false, timeout: 150_000 }, async t => {
  const run = (name, body) => t.test(name, { skip: process.env.FRONTEND_TEST_PATTERN
    ? !new RegExp(process.env.FRONTEND_TEST_PATTERN).test(name) : false }, body);
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
  const { default: react } = await import(pathToFileURL(require.resolve('@vitejs/plugin-react')).href);
  const { default: tailwindcss } = await import(pathToFileURL(require.resolve('@tailwindcss/vite')).href);
  const envDir = await mkdtemp(path.join(os.tmpdir(), 'naruto-admin-empty-env-'));
  const server = await createServer({ configFile: false, root, envDir, plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': root } }, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  let browser;
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
    async function fixture(isAdmin = true, viewport = { width: 1280, height: 900 }, touch = false) {
      const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, timezoneId: 'UTC' });
      const page = await context.newPage(); page.setDefaultTimeout(8_000);
      // Only this isolated page's clock changes: Beijing is already October 8 while UTC is October 7.
      await page.clock.setFixedTime(new Date('2026-10-07T16:30:00.000Z'));
      const state = { users: [structuredClone(admin), structuredClone(user)], mutations: [], adminReads: [], runReads: [], runReplies: {}, runResponseOverride: null, runGate: null, listGate: null, errors: [], access: isAdmin, failDaily: false, extraDaily: [],
        failureDetails: { errorCode: 'daily_failed', errorMessage: '日常任务执行失败，请查看执行日志。' }, detailStatus: 200, detailIdentityOverride: null, moreGate: null,
        detailResponse: { taskId: 'failed', errorCode: 'daily_failed', errorMessage: '具体错误：VisualError: 未能识别装备材料页面；执行阶段 daily 失败',
          actionIndex: 18, actionTotal: 35, actionName: '装备进阶', truncated: false,
          logs: [
            { id: '1000-0', time: '2026-10-08T00:20:00.000Z', level: 'INFO', message: '动作 18/35：装备进阶', actionIndex: 18, actionTotal: 35 },
            { id: '1001-0', time: '2026-10-08T00:20:10.000Z', level: 'WARNING', message: '装备材料识别重试 3 次仍未确认' },
            { id: '1002-0', time: '2026-10-08T00:20:11.000Z', level: 'ERROR', message: '具体错误：VisualError: 未能识别装备材料页面；执行阶段 daily 失败' },
          ] } };
      page.on('pageerror', error => state.errors.push(error.message));
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const method = route.request().method();
        const reply = (json, status = 200) => route.fulfill({ status, json });
        if (url.pathname === '/api/health') return reply({ ok: true, environment: 'test' });
        if (url.pathname === '/api/achievements') return reply({ totalRequests: 0 });
        if (url.pathname === '/api/auth/me') return reply({ user: { ...admin, isAdmin: state.access } });
        if (url.pathname === '/api/task-runs/latest') return reply({ task: null, run: null });
        if (url.pathname.startsWith('/api/admin/')) {
          if (!state.access) return reply({ error: '需要管理员权限。' }, 403);
          if (method === 'GET' && url.pathname !== '/api/admin/daily-tasks/runs') state.adminReads.push(url.pathname + url.search);
          else if (method !== 'GET') state.mutations.push({ path: url.pathname, method, body: route.request().postDataJSON() });
          if (url.pathname.endsWith('/logs')) {
            if (url.searchParams.get('after') !== '0-0' && state.moreGate) await state.moreGate;
            if (state.detailStatus !== 200) return reply({ error: '任务日志暂时不可用，请稍后重试。' }, state.detailStatus);
            const compare = (left, right) => {
              const [lm, ls] = left.split('-').map(BigInt), [rm, rs] = right.split('-').map(BigInt);
              return lm < rm ? -1 : lm > rm ? 1 : ls < rs ? -1 : ls > rs ? 1 : 0;
            };
            const taskId = url.pathname.split('/')[4];
            const after = url.searchParams.get('after') || '0-0';
            const remaining = state.detailResponse.logs.filter(log => compare(log.id, after) > 0);
            const logs = remaining.slice(0, 100);
            const current = taskId === task.id ? task : taskId === 'running' ? { status: 'running_daily' }
              : taskId === 'failed' ? { status: 'failed' } : state.extraDaily.find(item => item.id === taskId);
            return reply({ taskId: state.detailIdentityOverride || taskId, status: state.detailResponse.status ?? current?.status ?? null, logs,
              nextCursor: logs.at(-1)?.id || after });
          }
          if (url.pathname === '/api/admin/monthly-stats') {
            const month = url.searchParams.get('month'), sort = url.searchParams.get('sort');
            const items = [{ userId: 'naruto', username: 'Naruto_01', requestCount: 30, requestDays: 3 },
              { userId: 'sasuke', username: 'Sasuke_02', requestCount: 12, requestDays: 7 }];
            if (sort === 'days') items.reverse();
            return reply({ items: month === '2020-01' ? [] : items.map((item, index) => ({ ...item, rank: index + 1, note: state.users.find(account => account.username === item.username)?.note ?? '' })),
              total: month === '2020-01' ? 0 : 2, totalRequests: month === '2020-01' ? 0 : 42,
              month, sort, page: 1, pageSize: 20, timeZone: 'Asia/Shanghai' });
          }
          if (url.pathname === '/api/admin/daily-tasks/runs') {
            const ids = (url.searchParams.get('ids') || '').split(',');
            state.runReads.push(ids);
            const items = ids.map(id => ({ id, run: state.runReplies[id] ?? null }));
            if (state.runGate) await state.runGate;
            return reply(state.runResponseOverride ?? { items });
          }
          if (url.pathname === '/api/admin/daily-tasks') {
            if (state.listGate) await state.listGate;
            if (state.failDaily) return reply({ error: '任务日志暂时不可用，请稍后重试。' }, 503);
            const selectedDate = url.searchParams.get('date');
            const mainTask = url.searchParams.get('mainTask') || 'daily';
            const items = [task, { ...task, id: 'running', username: 'Sasuke_02', scannedAt: null, completedAt: null, status: 'running_daily' },
              { ...task, id: 'failed', username: 'Sakura_03', completedAt: null, status: 'failed', ...state.failureDetails }, ...state.extraDaily]
              .map(item => ({ ...item, note: state.users.find(account => account.username === item.username)?.note ?? item.note ?? '' }))
              .filter(item => item.mainTask === mainTask)
              .filter(item => !selectedDate || new Date(Date.parse(item.requestedAt) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10) === selectedDate);
            return reply({ items, total: items.length, page: 1, pageSize: 20, mainTask,
              ...(selectedDate ? { selectedDate } : {}), startDate: '2026-10-02', date: '2026-10-08', timeZone: 'Asia/Shanghai' });
          }
          if (url.pathname === '/api/admin/users' && method === 'GET') {
            const search = (url.searchParams.get('search') || '').toLowerCase();
            const status = url.searchParams.get('status') || 'all';
            const filtered = state.users.filter(value => {
              const accountStatus = !value.isInvalid ? 'enabled' : value.applicationStatus === 'pending' ? 'pending'
                : value.applicationStatus === 'rejected' ? 'rejected' : 'disabled';
              return (status === 'all' || accountStatus === status)
                && (value.username.toLowerCase().includes(search) || (value.note ?? '').toLowerCase().includes(search));
            });
            const page = Number(url.searchParams.get('page') || 1);
            return reply({ items: filtered.slice((page - 1) * 20, page * 20), total: filtered.length, page, pageSize: 20 });
          }
          if (url.pathname === '/api/admin/users' && method === 'POST') {
            const input = route.request().postDataJSON();
            if (state.users.some(value => value.username.toLowerCase() === input.username.trim().toLowerCase())) return reply({ error: '该用户名已被注册。' }, 409);
            const created = { ...user, ...input, id: '10000000-0000-4000-8000-000000000003', username: input.username.trim(), applicationStatus: null };
            delete created.password; state.users.push(created); return reply({ user: created }, 201);
          }
          const target = state.users.find(value => url.pathname === `/api/admin/users/${value.id}`);
          if (target && method === 'GET') return reply({ user: target });
          if (target && method === 'PATCH') {
            const input = route.request().postDataJSON();
            Object.assign(target, { username: input.username.trim(), note: input.note ?? target.note ?? '', isAdmin: input.isAdmin, isInvalid: input.isInvalid });
            return reply({ user: target });
          }
          if (target && method === 'DELETE') { state.users = state.users.filter(value => value !== target); return route.fulfill({ status: 204 }); }
        }
        state.errors.push(`Unexpected API ${method} ${url.pathname}`); return reply({}, 404);
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.locator('span:visible').filter({ hasText: /^管理员账号$/ }).first().waitFor();
      return { context, page, state, async open(name) { await page.getByRole('button', { name: /^(管理员|管理员账号)$/ }).click(); await page.getByRole('menuitem', { name }).click(); },
        async close() { await context.close(); assert.deepEqual(state.errors, []); } };
    }


    await run('意见反馈在手机上提交图文，管理员审核后本人能看到结果', async () => {
      const items = [];
      const picture = path.join(root, 'public/icons/ink-leaf.png');
      const button = (page, name) => page.getByRole('button', { name, exact: true });
      function mockFeedback(page) {
        return page.route(url => url.origin === origin && /^\/api\/(?:admin\/)?feedback(?:\/|$)/.test(url.pathname), async route => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.pathname.includes('/images/')) {
            assert.equal(url.pathname, `/api/feedback/${task.id}/images/1`);
            assert.equal(request.method(), 'GET');
            return route.fulfill({ path: picture });
          }
          if (request.method() === 'GET') {
            const status = url.searchParams.get('status');
            return route.fulfill({ json: { items: items.filter(item => status === 'all' || item.status === status), hasMore: false } });
          }
          const input = request.postDataJSON();
          if (url.pathname === '/api/feedback') {
            assert.equal(input.content, '希望优化移动端');
            assert.equal(input.images.length, 1);
            assert.match(input.images[0], /^data:image\/jpeg;base64,\/9j/);
            items.push({ id: task.id, username: user.username, content: input.content, status: 'pending',
              imageCount: 1, createdAt: task.requestedAt, reviewedAt: null });
            return route.fulfill({ status: 201, json: { id: task.id } });
          }
          assert.equal(url.pathname, `/api/admin/feedback/${task.id}/review`);
          assert.equal(input.decision, 'accepted');
          items[0].status = input.decision;
          items[0].reviewedAt = task.completedAt;
          return route.fulfill({ json: { status: input.decision } });
        });
      }
      const mobile = await fixture(false, { width: 360, height: 740 }, true);
      const reviewer = await fixture();
      try {
        const { page } = mobile;
        await mockFeedback(page);
        await mockFeedback(reviewer.page);
        await button(page, '打开导航菜单').tap();
        await button(page, '意见反馈').click();
        assert.equal(await button(page, '提交反馈').isDisabled(), true);
        await page.getByLabel('改进建议').fill(' 希望优化移动端 ');
        await page.locator('input[type=file]').setInputFiles([picture, picture]);
        await button(page, '移除图片 2').click();
        await button(page, '提交反馈').click();
        await page.getByText('待审核', { exact: true }).waitFor();
        await button(page, '查看反馈图片 1').click();
        await page.getByRole('dialog', { name: '图片预览' }).waitFor();
        const preview = page.getByRole('img', { name: '反馈图片', exact: true });
        assert.ok(await preview.evaluate(async image => {
          await image.decode();
          return image.naturalWidth > 0 && image.naturalHeight > 0;
        }));
        await page.keyboard.press('Escape');
        await page.getByRole('dialog', { name: '图片预览' }).waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await reviewer.open('意见反馈审核');
        await reviewer.page.getByText('希望优化移动端').waitFor();
        await button(reviewer.page, '采纳').click();
        await button(reviewer.page, '确认采纳').click();
        await reviewer.page.getByText('反馈已采纳。').waitFor();
        await button(page, '刷新反馈').click();
        await page.getByText('已采纳', { exact: true }).waitFor();
      } finally { await Promise.all([mobile.close(), reviewer.close()]); }
    });

    await run('45 applications load once and local pages request only their runs, including revisits and refresh', async () => {
      const f = await fixture();
      try {
        f.state.extraDaily.push(...Array.from({ length: 42 }, (_, index) => ({ ...task,
          id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, username: `Cached_${index}`,
          scannedAt: null, completedAt: null, status: 'queued' })));
        await f.open('近七天扫码情况');
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await dialog.getByText('共 45 条 · 第 1 页 / 3 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        assert.equal(f.state.adminReads.length, 1);
        assert.equal(new URL(f.state.adminReads[0], origin).searchParams.has('page'), false);
        assert.equal(await dialog.getByRole('row').count(), 21);
        assert.deepEqual(f.state.runReads.map(ids => ids.length), [20]);
        const firstIds = f.state.runReads[0];
        await dialog.getByRole('button', { name: '下一页', exact: true }).click();
        await dialog.getByText('共 45 条 · 第 2 页 / 3 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        assert.equal(f.state.adminReads.length, 1);
        assert.equal(f.state.runReads[1].length, 20);
        assert.equal(f.state.runReads[1].some(id => firstIds.includes(id)), false);
        await dialog.getByRole('button', { name: '下一页', exact: true }).click();
        await dialog.getByText('共 45 条 · 第 3 页 / 3 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        assert.equal(await dialog.getByRole('row').count(), 6);
        assert.deepEqual(f.state.runReads.map(ids => ids.length), [20, 20, 5]);
        const changed = f.state.extraDaily[17];
        f.state.runReplies[changed.id] = { taskId: changed.id, status: 'opening_game', startedAt: task.requestedAt, finishedAt: null };
        await dialog.getByRole('button', { name: '上一页', exact: true }).click();
        await dialog.getByText('共 45 条 · 第 2 页 / 3 页', { exact: true }).waitFor();
        await dialog.getByRole('row').filter({ hasText: changed.username }).getByText('打开游戏', { exact: true }).waitFor();
        assert.deepEqual(f.state.runReads[3], f.state.runReads[1]);
        assert.equal(f.state.adminReads.length, 1);
        const refreshedRuns = f.page.waitForResponse(response => response.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('button', { name: '刷新', exact: true }).click(); await refreshedRuns;
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        assert.equal(f.state.adminReads.length, 2);
        assert.equal(f.state.runReads.length, 5);
      } finally { await f.close(); }
    });

    await run('late page runs are canceled, cannot replace another page and malformed IDs are rejected', async () => {
      const f = await fixture();
      let release;
      try {
        f.state.extraDaily.push(...Array.from({ length: 42 }, (_, index) => ({ ...task,
          id: `40000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, username: `Late_${index}`,
          scannedAt: null, completedAt: null, status: 'queued' })));
        await f.open('近七天扫码情况');
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await dialog.getByText('共 45 条 · 第 1 页 / 3 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        f.state.runGate = new Promise(resolve => { release = resolve; });
        const read = f.page.waitForRequest(request => request.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('button', { name: '下一页', exact: true }).click(); await read;
        const aborted = f.page.waitForEvent('requestfailed', request => request.url().includes('/daily-tasks/runs?'));
        f.state.runGate = null;
        await dialog.getByRole('button', { name: '下一页', exact: true }).click(); await aborted;
        await dialog.getByText('共 45 条 · 第 3 页 / 3 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        release();
        assert.equal(f.state.adminReads.length, 1);
        assert.equal(await dialog.getByRole('row').count(), 6);
        assert.doesNotMatch(await dialog.innerText(), /Late_17\b/);
        f.state.runResponseOverride = { items: f.state.runReads[0].map(id => ({ id, run: null })) };
        await dialog.getByRole('button', { name: '上一页', exact: true }).click();
        await dialog.getByRole('alert').filter({ hasText: '返回信息异常' }).waitFor();
        assert.match(await dialog.innerText(), /Late_17/);
        assert.equal(f.state.adminReads.length, 1);
      } finally { release?.(); await f.close(); }
    });

    await run('date and type changes clear old lists, empty lists skip runs and close cancels pending reads', async () => {
      const f = await fixture();
      let release;
      try {
        await f.open('近七天扫码情况');
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        const runs = f.state.runReads.length;
        await dialog.getByRole('combobox', { name: '任务类型', exact: true }).click();
        await f.page.getByRole('option', { name: '刷周胜', exact: true }).click();
        await dialog.getByText('这一天没有周胜申请', { exact: true }).waitFor();
        assert.equal(f.state.runReads.length, runs);
        assert.doesNotMatch(await dialog.innerText(), /Naruto_01|Sasuke_02|Sakura_03/);
        f.state.listGate = new Promise(resolve => { release = resolve; });
        const read = f.page.waitForRequest(request => new URL(request.url()).pathname === '/api/admin/daily-tasks');
        await dialog.getByRole('combobox', { name: '查看日期', exact: true }).click();
        await f.page.getByRole('option', { name: '2026-10-07（昨天）', exact: true }).click(); await read;
        const aborted = f.page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/admin/daily-tasks');
        await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await aborted;
        await dialog.waitFor({ state: 'hidden' });
        f.state.listGate = null; release();
        const reads = f.state.adminReads.length;
        await f.open('近七天扫码情况');
        await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        assert.equal(f.state.adminReads.length, reads + 1);
        assert.equal(f.state.runReads.length, runs + 1);
      } finally { release?.(); await f.close(); }
    });

    await run('closing cancels pending runs and a forbidden runs response closes the list and clears cached users', async () => {
      const f = await fixture();
      let release;
      try {
        f.state.runGate = new Promise(resolve => { release = resolve; });
        const read = f.page.waitForRequest(request => request.url().includes('/daily-tasks/runs?'));
        await f.open('近七天扫码情况'); await read;
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        const aborted = f.page.waitForEvent('requestfailed', request => request.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await aborted;
        await dialog.waitFor({ state: 'hidden' });
        f.state.runGate = null; release();
        await f.open('近七天扫码情况');
        await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        await f.page.route('**/api/admin/daily-tasks/runs?*', route => route.fulfill({ status: 403, json: { error: '需要管理员权限。' } }));
        await dialog.getByRole('button', { name: '刷新', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        assert.equal(await f.page.getByRole('cell', { name: user.username, exact: true }).count(), 0);
        assert.equal(await f.page.getByRole('button', { name: '管理员', exact: true }).count(), 0);
      } finally { release?.(); await f.close(); }
    });

    await run('switching task type cancels old runs and changing date cancels the previous list without leaking records', async () => {
      const f = await fixture();
      let releaseRuns, releaseList;
      try {
        f.state.runGate = new Promise(resolve => { releaseRuns = resolve; });
        const firstRun = f.page.waitForRequest(request => request.url().includes('/daily-tasks/runs?'));
        await f.open('近七天扫码情况'); await firstRun;
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        const abortedRun = f.page.waitForEvent('requestfailed', request => request.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('combobox', { name: '任务类型', exact: true }).click();
        await f.page.getByRole('option', { name: '刷周胜', exact: true }).click(); await abortedRun;
        await dialog.getByText('这一天没有周胜申请', { exact: true }).waitFor();
        f.state.runGate = null; releaseRuns();
        assert.doesNotMatch(await dialog.innerText(), /Naruto_01|Sasuke_02|Sakura_03/);
        f.state.listGate = new Promise(resolve => { releaseList = resolve; });
        const firstList = f.page.waitForRequest(request => new URL(request.url()).pathname === '/api/admin/daily-tasks');
        await dialog.getByRole('combobox', { name: '任务类型', exact: true }).click();
        await f.page.getByRole('option', { name: '刷日常', exact: true }).click(); await firstList;
        assert.doesNotMatch(await dialog.innerText(), /Naruto_01|Sasuke_02|Sakura_03/);
        const abortedList = f.page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/admin/daily-tasks');
        f.state.listGate = null;
        await dialog.getByRole('combobox', { name: '查看日期', exact: true }).click();
        await f.page.getByRole('option', { name: '2026-10-07（昨天）', exact: true }).click(); await abortedList;
        await dialog.getByText('这一天没有日常申请', { exact: true }).waitFor();
        releaseList();
        assert.doesNotMatch(await dialog.innerText(), /Naruto_01|Sasuke_02|Sakura_03/);
        assert.equal(f.state.runReads.length, 1, 'Empty replacement filters do not start status reads');
      } finally { releaseRuns?.(); releaseList?.(); await f.close(); }
    });

    await run('refresh keeps the last nonempty run while replacing request metadata and resets that cache on close', async () => {
      const f = await fixture();
      const id = '50000000-0000-4000-8000-000000000001';
      try {
        const cached = { ...task, id, username: 'Refresh_Metadata', note: '原备注', status: 'queued', scannedAt: null, completedAt: null };
        f.state.extraDaily.push(cached);
        f.state.runReplies[id] = { taskId: id, status: 'completed', startedAt: task.requestedAt,
          authorizedAt: '2026-10-08T01:05:00.000Z', finishedAt: '2026-10-08T01:10:00.000Z' };
        await f.open('近七天扫码情况');
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await dialog.getByRole('row').filter({ hasText: '原备注' }).getByText('已完成', { exact: true }).waitFor();
        assert.match(await dialog.getByRole('row').filter({ hasText: '原备注' }).innerText(), /09:05:00.*09:10:00/s);
        cached.note = '刷新后的备注'; cached.username = 'Fresh_Username'; delete f.state.runReplies[id];
        const runs = f.page.waitForResponse(response => response.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('button', { name: '刷新', exact: true }).click(); await runs;
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        const updated = dialog.getByRole('row').filter({ hasText: '刷新后的备注' });
        assert.match(await updated.innerText(), /已完成/);
        assert.match(await updated.innerText(), /09:05:00.*09:10:00/s);
        assert.equal(await updated.getByRole('button', { name: 'Fresh_Username的日志详情', exact: true }).count(), 1);
        assert.equal(await dialog.getByText('原备注', { exact: true }).count(), 0);
        await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
        await f.open('近七天扫码情况');
        await dialog.getByRole('row').filter({ hasText: '刷新后的备注' }).getByText('排队中', { exact: true }).waitFor();
      } finally { await f.close(); }
    });

    await run('refresh clamps the stored page so later list growth does not jump back to the removed page', async () => {
      const f = await fixture();
      try {
        f.state.extraDaily.push(...Array.from({ length: 38 }, (_, index) => ({ ...task,
          id: `60000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, username: `Clamp_${index}` })));
        await f.open('近七天扫码情况');
        const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await dialog.getByText('共 41 条 · 第 1 页 / 3 页', { exact: true }).waitFor();
        await dialog.getByRole('button', { name: '下一页', exact: true }).click();
        await dialog.getByText('共 41 条 · 第 2 页 / 3 页', { exact: true }).waitFor();
        await dialog.getByRole('button', { name: '下一页', exact: true }).click();
        await dialog.getByText('共 41 条 · 第 3 页 / 3 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        const removed = f.state.extraDaily.pop();
        let runs = f.page.waitForResponse(response => response.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('button', { name: '刷新', exact: true }).click(); await runs;
        await dialog.getByText('共 40 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        f.state.extraDaily.push(removed);
        runs = f.page.waitForResponse(response => response.url().includes('/daily-tasks/runs?'));
        await dialog.getByRole('button', { name: '刷新', exact: true }).click(); await runs;
        await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
        assert.match(await dialog.innerText(), /共 41 条 · 第 2 页 \/ 3 页/);
        assert.equal(f.state.runReads.at(-1).length, 20);
      } finally { await f.close(); }
    });

    await run('account status filters combine with search, preserve state and recover from editing the final page on desktop and mobile', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport, viewport.width < 768);
        try {
          f.state.users.push(...Array.from({ length: 21 }, (_, index) => ({ ...user, id: `pending-${index}`,
            username: `Pending_${String(index).padStart(2, '0')}`, note: '筛选成员', isInvalid: true, applicationStatus: 'pending' })),
            { ...user, id: 'enabled-pending', username: 'Enabled_Pending', note: '筛选成员', applicationStatus: 'pending' },
            { ...user, id: 'rejected', username: 'Rejected_User', note: '筛选成员', isInvalid: true, applicationStatus: 'rejected' },
            { ...user, id: 'disabled-null', username: 'Disabled_Null', isInvalid: true, applicationStatus: null },
            { ...user, id: 'disabled-approved', username: 'Disabled_Approved', isInvalid: true, applicationStatus: 'approved' });
          await f.open('用户管理');
          const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
          const picker = list.getByRole('combobox', { name: '筛选账号状态', exact: true });
          const search = list.getByRole('textbox', { name: '搜索用户名或备注', exact: true });
          await picker.waitFor();
          assert.equal(await picker.innerText(), '全部状态');
          assert.equal(await picker.getAttribute('data-slot'), 'select-trigger');
          await list.getByText('共 27 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.deepEqual([...new Set(f.state.adminReads)], ['/api/admin/users?search=&page=1']);
          await picker.click();
          assert.deepEqual(await f.page.getByRole('option').allTextContents(), ['全部状态', '已启用', '待审核', '已拒绝', '已停用']);
          await f.page.getByRole('option', { name: '已启用', exact: true }).click();
          await list.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.at(-1), '/api/admin/users?search=&page=1&status=enabled');
          await list.getByText('Enabled_Pending', { exact: true }).waitFor();
          assert.equal(await list.getByText('Pending_00', { exact: true }).count(), 0);
          await picker.click(); await f.page.getByRole('option', { name: '已拒绝', exact: true }).click();
          await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          await list.getByText('Rejected_User', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.at(-1), '/api/admin/users?search=&page=1&status=rejected');
          await picker.click(); await f.page.getByRole('option', { name: '已停用', exact: true }).click();
          await list.getByText('共 2 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          await list.getByText('Disabled_Null', { exact: true }).waitFor();
          await list.getByText('Disabled_Approved', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.at(-1), '/api/admin/users?search=&page=1&status=disabled');
          await picker.click(); await f.page.getByRole('option', { name: '待审核', exact: true }).click();
          await list.getByText('共 21 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          await list.getByRole('button', { name: '下一页', exact: true }).click();
          await list.getByText('共 21 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.at(-1), '/api/admin/users?search=&page=2&status=pending');
          await picker.click(); await f.page.getByRole('option', { name: '全部状态', exact: true }).click();
          await list.getByText('共 27 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.at(-1), '/api/admin/users?search=&page=1', 'Selecting all removes the status query and resets pagination');
          await picker.click(); await f.page.getByRole('option', { name: '待审核', exact: true }).click();
          await list.getByText('共 21 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          await list.getByRole('button', { name: '下一页', exact: true }).click();
          await list.getByText('共 21 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          await search.fill('筛选成员'); await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('共 21 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          const keywordQuery = encodeURIComponent('筛选成员');
          assert.equal(f.state.adminReads.at(-1), `/api/admin/users?search=${keywordQuery}&page=1&status=pending`);
          assert.equal(await list.getByText('Enabled_Pending', { exact: true }).count(), 0, 'Keyword and status are applied together');
          await list.getByRole('button', { name: '下一页', exact: true }).click();
          await list.getByText('共 21 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          const refreshResponse = f.page.waitForResponse(response => response.url().endsWith(`/api/admin/users?search=${keywordQuery}&page=2&status=pending`));
          await list.getByRole('button', { name: '刷新', exact: true }).click(); await refreshResponse;
          assert.equal(f.state.adminReads.at(-1), `/api/admin/users?search=${keywordQuery}&page=2&status=pending`);
          await search.fill('尚未提交的搜索词');
          await picker.click(); await f.page.getByRole('option', { name: '已启用', exact: true }).click();
          await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          await list.getByText('Enabled_Pending', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.at(-1), `/api/admin/users?search=${keywordQuery}&page=1&status=enabled`, 'Status changes preserve the submitted keyword instead of the unsubmitted draft');
          await list.getByRole('button', { name: 'Close', exact: true }).click(); await list.waitFor({ state: 'hidden' });
          await f.open('用户管理'); await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(await picker.innerText(), '已启用');
          assert.equal(f.state.adminReads.at(-1), `/api/admin/users?search=${keywordQuery}&page=1&status=enabled`);
          await search.fill('不存在的用户名'); await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('没有匹配的用户', { exact: true }).waitFor();
          assert.equal(await picker.innerText(), '已启用');
          assert.equal(await list.getByRole('button', { name: '下一页', exact: true }).isDisabled(), true);
          await search.fill(''); await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          await picker.click(); await f.page.getByRole('option', { name: '待审核', exact: true }).click();
          await list.getByText('共 21 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          const box = await list.boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= viewport.width);
          assert.equal(await list.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          await mkdir(path.join(repository, '.data/admin-preview'), { recursive: true });
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository, `.data/admin-preview/users-status-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await list.getByRole('button', { name: '下一页', exact: true }).click();
          await list.getByText('共 21 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          await list.getByRole('button', { name: '编辑 Pending_20', exact: true }).click();
          const edit = f.page.getByRole('dialog', { name: '编辑用户', exact: true });
          await edit.getByLabel('账号状态', { exact: true }).click(); await f.page.getByRole('option', { name: '启用', exact: true }).click();
          const readsBeforeSave = f.state.adminReads.length;
          await edit.getByRole('button', { name: '保存修改', exact: true }).click();
          await list.getByText('共 20 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(f.state.mutations.at(-1).body.isInvalid, false);
          assert.equal(await picker.innerText(), '待审核');
          assert.equal(f.state.adminReads.at(-1), '/api/admin/users?search=&page=1&status=pending');
          assert.ok(f.state.adminReads.slice(readsBeforeSave).every(url => url.endsWith('&status=pending')), 'Editing never drops the selected status filter');
          assert.equal(await list.getByText('Pending_20', { exact: true }).count(), 0);
          assert.equal(await list.getByRole('button', { name: '下一页', exact: true }).isDisabled(), true);
          await picker.click(); await f.page.getByRole('option', { name: '已启用', exact: true }).click();
          await list.getByText('共 4 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          await list.getByText('Pending_20', { exact: true }).waitFor();
          assert.equal(f.state.mutations.length, 1);
        } finally { await f.close(); }
      }
    });

    await run('administrator notes can be created, viewed, searched and cleared without changing usernames on desktop and mobile', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport, viewport.width < 768);
        try {
          f.state.users[0].note = '当前管理员';
          f.state.users.push({ ...user, id: 'plain-note-user', username: 'Plain_User' },
            { ...user, id: 'long-note-user', username: 'VeryLongUsername12345678', note: '长备注'.repeat(30) });
          await f.open('用户管理');
          const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
          await list.getByRole('button', { name: `编辑 ${user.username}`, exact: true }).click();
          const edit = f.page.getByRole('dialog', { name: '编辑用户', exact: true });
          const note = edit.getByLabel('备注', { exact: true });
          await note.waitFor();
          assert.equal(await note.inputValue(), '', 'Existing users without note remain editable');
          await note.fill('备'.repeat(101));
          assert.equal([...await note.inputValue()].length, 100);
          await note.fill('😀'.repeat(100));
          assert.equal(await note.inputValue(), '😀'.repeat(100), 'The 100-character limit counts emoji as one character each');
          assert.match(await edit.innerText(), /仅管理员可见/);
          assert.match(await edit.innerText(), /登录.*用户名|用户名.*登录/);
          const readableNote = '小林 · QQ 群成员';
          await note.fill(readableNote);
          assert.equal(await edit.getByLabel('用户名', { exact: true }).inputValue(), user.username);
          assert.equal(await edit.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          await mkdir(path.join(repository, '.data/admin-preview'), { recursive: true });
          if (viewport.width < 768) await f.page.screenshot({ animations: 'disabled', path: path.join(repository, '.data/admin-preview/user-note-editor-mobile.png') });
          await edit.getByRole('button', { name: '保存修改', exact: true }).click();
          await list.getByText(readableNote, { exact: true }).waitFor();
          assert.equal(f.state.mutations.at(-1).body.username, user.username);
          assert.equal(f.state.mutations.at(-1).body.note, readableNote);
          assert.equal(f.state.mutations.at(-1).body.password, '');
          const accountRow = list.getByRole('row').filter({ has: f.page.getByRole('button', { name: `编辑 ${user.username}`, exact: true }) });
          const originalUsername = accountRow.getByText(user.username, { exact: true });
          const noteText = accountRow.getByText(readableNote, { exact: true });
          await originalUsername.waitFor();
          const nameBox = await originalUsername.boundingBox(), noteBox = await noteText.boundingBox();
          assert.ok(noteBox.x >= nameBox.x + nameBox.width - 1, 'The note is beside the username');
          assert.ok(Math.abs((noteBox.y + noteBox.height / 2) - (nameBox.y + nameBox.height / 2)) <= 1, 'Username and note share one visual line');
          assert.equal(await accountRow.locator('[data-slot="badge"]').filter({ hasText: readableNote }).count(), 1);
          assert.equal(await accountRow.getByTitle(readableNote, { exact: true }).count(), 1);
          assert.doesNotMatch(await accountRow.innerText(), /备注：/);
          const currentRow = list.getByRole('row').filter({ has: f.page.getByRole('button', { name: `编辑 ${admin.username}`, exact: true }) });
          const currentNameBox = await currentRow.getByText(admin.username, { exact: true }).boundingBox();
          const currentBadgeBox = await currentRow.getByTitle('当前账号', { exact: true }).boundingBox();
          assert.ok(Math.abs((currentBadgeBox.y + currentBadgeBox.height / 2) - (currentNameBox.y + currentNameBox.height / 2)) <= 1,
            'The current-account badge also stays on the username line');
          async function assertCompactRows() {
            const measurements = await list.locator('tbody tr').evaluateAll(rows => rows.map(row => ({
              height: row.getBoundingClientRect().height,
              fits: row.cells[0].firstElementChild.scrollWidth <= row.cells[0].firstElementChild.clientWidth,
            })));
            const heights = measurements.map(row => row.height);
            assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, 'Rows with a note, without a note and for the current account have equal height');
            if (viewport.width >= 1024) assert.ok(Math.max(...heights) <= 46, 'Notes do not increase the compact desktop row height');
            else assert.ok(await list.locator('[data-slot="table-container"]').evaluate(el => el.scrollWidth <= el.clientWidth),
              'Mobile account details and actions fit without sideways scrolling');
            assert.ok(measurements.every(row => row.fits), 'Long usernames and notes stay inside their name cell');
            return heights;
          }
          await assertCompactRows();
          await list.locator('[data-slot="table-container"]').evaluate(element => { element.scrollLeft = 0; });
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository,
            `.data/admin-preview/users-note-inline-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await list.getByRole('button', { name: `查看 ${user.username}`, exact: true }).click();
          const view = f.page.getByRole('dialog', { name: '查看用户', exact: true });
          await view.getByLabel('备注', { exact: true }).waitFor();
          assert.equal(await view.getByLabel('备注', { exact: true }).inputValue(), readableNote);
          assert.equal(await view.getByLabel('备注', { exact: true }).getAttribute('readonly'), '');
          assert.equal(await view.getByLabel('用户名', { exact: true }).inputValue(), user.username);
          await view.getByRole('button', { name: '关闭', exact: true }).click();
          const search = list.getByRole('textbox', { name: '搜索用户名或备注', exact: true });
          assert.equal(await search.getAttribute('placeholder'), '搜索用户名或备注');
          await search.fill('小林'); await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.match(f.state.adminReads.at(-1), /search=%E5%B0%8F%E6%9E%97&page=1$/);
          assert.equal(await list.getByText(user.username, { exact: true }).count(), 1);
          await search.fill(''); await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('共 4 条 · 第 1 页 / 1 页', { exact: true }).waitFor();

          await list.getByRole('button', { name: '新增用户', exact: true }).click();
          const create = f.page.getByRole('dialog', { name: '新增用户', exact: true });
          await create.getByLabel('用户名', { exact: true }).fill('Noted_User');
          await create.getByLabel('登录密码', { exact: true }).fill('fixture-password');
          await create.getByLabel('备注', { exact: true }).fill('新朋友');
          await create.getByRole('button', { name: '创建用户', exact: true }).click();
          await list.getByText('新朋友', { exact: true }).waitFor();
          assert.deepEqual(f.state.mutations.at(-1).body, { username: 'Noted_User', note: '新朋友', password: 'fixture-password', isAdmin: false, isInvalid: false });
          assert.equal(await list.getByText('Noted_User', { exact: true }).count(), 1);

          const literal = '<img src=x onerror=window.noteInjected=true>';
          await list.getByRole('button', { name: `编辑 ${user.username}`, exact: true }).click();
          await note.fill(literal); await edit.getByRole('button', { name: '保存修改', exact: true }).click();
          await list.getByText(literal, { exact: true }).waitFor();
          assert.equal(await list.locator('img').count(), 0, 'Administrator notes are rendered as literal text');
          assert.equal(await f.page.evaluate(() => window.noteInjected), undefined);
          const tableBefore = await list.getByRole('table').boundingBox();
          const longNote = 'N'.repeat(100);
          await list.getByRole('button', { name: `编辑 ${user.username}`, exact: true }).click();
          await note.fill(longNote); await edit.getByRole('button', { name: '保存修改', exact: true }).click();
          await list.getByText(longNote, { exact: true }).waitFor();
          assert.equal(await accountRow.getByTitle(longNote, { exact: true }).count(), 1, 'The full note remains available in its title');
          assert.ok(await accountRow.getByText(longNote, { exact: true }).evaluate(element =>
            getComputedStyle(element).textOverflow === 'ellipsis' && element.scrollWidth > element.clientWidth), 'Long note text is truncated');
          t.diagnostic(`Compact user row heights at ${viewport.width}px: ${JSON.stringify(await assertCompactRows())}`);
          assert.ok((await list.getByRole('table').boundingBox()).width <= tableBefore.width + 1, 'An unbroken 100-character note must not widen the table');
          assert.equal(await list.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          await search.fill(longNote); assert.equal(await search.inputValue(), longNote, 'Search supports the complete 100-character note');
          await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          await list.getByRole('button', { name: `编辑 ${user.username}`, exact: true }).click();
          await note.fill(''); await edit.getByRole('button', { name: '保存修改', exact: true }).click();
          await list.getByText('没有匹配的用户', { exact: true }).waitFor();
          assert.equal(f.state.mutations.at(-1).body.note, '');
          assert.equal(f.state.mutations.at(-1).body.username, user.username);
          assert.equal(f.state.users.find(value => value.id === user.id).username, user.username);
          await search.fill(user.username); await list.getByRole('button', { name: '搜索', exact: true }).click();
          await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(await list.getByText(longNote, { exact: true }).count(), 0);
          assert.equal(await list.getByText(user.username, { exact: true }).count(), 1);
        } finally { await f.close(); }
      }
    });

    await run('scan history prefers trimmed notes while logs and monthly rankings preserve the original username', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport, viewport.width < 768);
        try {
          const note = '好友 <img src=x onerror=window.noteInjected=true>';
          f.state.users.find(value => value.id === user.id).note = note;
          f.state.extraDaily.push(
            { ...task, id: 'empty-note', username: 'Empty_Note', note: '' },
            { ...task, id: 'blank-note', username: 'Whitespace_Note', note: '  \t  ' },
            { ...task, id: 'padded-note', username: 'Padded_Note', note: '  同群好友  ' },
            { ...task, id: 'weekly-note', username: 'Arena_Original', note: '  周胜好友  ', mainTask: 'arena_weekly' });
          await f.open('近七天扫码情况');
          const history = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
          await history.getByText(note, { exact: true }).waitFor();
          assert.equal(await history.getByText(user.username, { exact: true }).count(), 0);
          assert.equal(await history.getByText(`备注：${note}`, { exact: true }).count(), 0);
          await history.getByText('Empty_Note', { exact: true }).waitFor();
          await history.getByText('Whitespace_Note', { exact: true }).waitFor();
          const trimmedNote = history.getByText('同群好友', { exact: true });
          await trimmedNote.waitFor();
          assert.equal(await trimmedNote.textContent(), '同群好友', 'The primary display name trims surrounding whitespace');
          assert.equal(await history.getByText('Padded_Note', { exact: true }).count(), 0);
          assert.doesNotMatch(await history.innerText(), /备注：/);
          assert.equal(await history.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          assert.equal(await history.locator('img').count(), 0);
          assert.equal(await f.page.evaluate(() => window.noteInjected), undefined);
          await history.getByRole('button', { name: `${user.username}的日志详情`, exact: true }).click();
          const logs = f.page.getByRole('dialog', { name: '日志详情', exact: true });
          await logs.getByText(`备注：${note}`, { exact: true }).waitFor();
          assert.match(await logs.innerText(), new RegExp(user.username));
          assert.equal(await logs.locator('img').count(), 0);
          assert.ok(f.state.adminReads.some(url => url.startsWith(`/api/admin/daily-tasks/${task.id}/logs?`)), 'Reading logs still addresses the real task ID');
          await logs.getByRole('button', { name: '关闭日志详情', exact: true }).click(); await logs.waitFor({ state: 'hidden' });
          const tableBefore = viewport.width >= 768 ? await history.getByRole('table').boundingBox() : null;
          const longNote = 'N'.repeat(100);
          f.state.extraDaily.push({ ...task, id: 'long-note', username: 'Long_Note', note: longNote });
          await history.getByRole('button', { name: '刷新', exact: true }).click();
          await history.getByText(longNote, { exact: true }).waitFor();
          assert.equal(await history.getByText('Long_Note', { exact: true }).count(), 0);
          assert.equal(await history.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          if (tableBefore) assert.ok((await history.getByRole('table').boundingBox()).width <= tableBefore.width + 1,
            'A long primary display name must not widen the desktop table');

          // The shared mock normalizes absent notes to an empty string; this one response exercises an older wire format without note.
          const missingNoteTask = { ...task, id: 'missing-note', username: 'Missing_Note' };
          delete missingNoteTask.note;
          await f.page.route('**/api/admin/daily-tasks?*', route => route.fulfill({ status: 200, json: {
            items: [missingNoteTask], total: 1, page: 1, pageSize: 20, mainTask: 'daily', selectedDate: '2026-10-08',
            startDate: '2026-10-02', date: '2026-10-08', timeZone: 'Asia/Shanghai',
          } }), { times: 1 });
          await history.getByRole('button', { name: '刷新', exact: true }).click();
          await history.getByText('Missing_Note', { exact: true }).waitFor();
          assert.doesNotMatch(await history.innerText(), /备注：/);

          await history.getByRole('combobox', { name: '任务类型', exact: true }).click();
          await f.page.getByRole('option', { name: '刷周胜', exact: true }).click();
          const weeklyName = history.getByText('周胜好友', { exact: true });
          await weeklyName.waitFor();
          assert.equal(await weeklyName.textContent(), '周胜好友');
          assert.equal(await history.getByText('Arena_Original', { exact: true }).count(), 0);
          assert.doesNotMatch(await history.innerText(), /备注：/);
          assert.equal(await history.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          await mkdir(path.join(repository, '.data/admin-preview'), { recursive: true });
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository,
            `.data/admin-preview/scan-display-name-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await history.getByRole('button', { name: 'Arena_Original的日志详情', exact: true }).click();
          await logs.getByText('已加载 3 条', { exact: true }).waitFor();
          assert.match(await logs.innerText(), /Arena_Original/);
          assert.ok(f.state.adminReads.some(url => url.startsWith('/api/admin/daily-tasks/weekly-note/logs?')));
          await logs.getByRole('button', { name: '关闭日志详情', exact: true }).click(); await logs.waitFor({ state: 'hidden' });
          await history.getByRole('button', { name: 'Close', exact: true }).click(); await history.waitFor({ state: 'hidden' });
          await f.open('月度排行榜');
          const ranking = f.page.getByRole('dialog', { name: '月度排行榜', exact: true });
          const rankedNote = ranking.getByText(note, { exact: true });
          await rankedNote.waitFor();
          await ranking.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))));
          const rankedUsername = ranking.getByText(user.username, { exact: true });
          assert.equal(await rankedUsername.count(), 1);
          const nameBox = await rankedUsername.boundingBox();
          const noteBox = await rankedNote.boundingBox();
          assert.ok(noteBox.x >= nameBox.x + nameBox.width - 1, 'The note sits beside the original username');
          assert.ok(Math.abs((noteBox.y + noteBox.height / 2) - (nameBox.y + nameBox.height / 2)) <= 1,
            'The username and note remain on the same line');
          assert.equal(await ranking.locator('[data-slot="badge"]').filter({ hasText: note }).count(), 1);
          assert.equal(await ranking.getByTitle(note, { exact: true }).count(), 1, 'The full note is available on hover');
          assert.doesNotMatch(await ranking.innerText(), /备注：/);
          const rowHeights = await ranking.locator('tbody tr').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
          assert.ok(Math.max(...rowHeights) - Math.min(...rowHeights) <= 1, 'Noted and unnoted ranking rows have equal height');
          assert.ok(rowHeights.every(height => height >= 44 && height <= 46), 'Ranking rows keep the compact original height');
          assert.equal(await ranking.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          assert.equal(await ranking.locator('img').count(), 0);
          assert.equal(await f.page.evaluate(() => window.noteInjected), undefined);
          const rankingWidth = (await ranking.getByRole('table').boundingBox()).width;
          f.state.users.find(value => value.id === user.id).note = longNote;
          await ranking.getByRole('button', { name: '刷新', exact: true }).click();
          const longRankedNote = ranking.getByText(longNote, { exact: true });
          await longRankedNote.waitFor();
          assert.equal(await ranking.getByTitle(longNote, { exact: true }).count(), 1);
          assert.ok(await longRankedNote.evaluate(element => getComputedStyle(element).textOverflow === 'ellipsis' && element.scrollWidth > element.clientWidth),
            'Long ranking notes are truncated instead of wrapping');
          assert.deepEqual(await ranking.locator('tbody tr').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height)), rowHeights);
          assert.ok((await ranking.getByRole('table').boundingBox()).width <= rankingWidth + 1, 'Long notes must not widen the ranking table');
          assert.equal(await ranking.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          assert.equal(await ranking.locator('tbody tr').first().locator('td').nth(1).locator('div').evaluate(element => element.scrollWidth <= element.clientWidth), true);
          console.log(`monthly inline notes ${viewport.width}px row heights: ${rowHeights.join(', ')}`);
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository,
            `.data/admin-preview/monthly-note-inline-long-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          if (viewport.width === 390) {
            await f.page.setViewportSize({ width: 320, height: 568 });
            await ranking.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
            assert.ok(await rankedUsername.evaluate(el => el.clientWidth >= 4 * parseFloat(getComputedStyle(el).fontSize)),
              '最窄屏的用户名应至少能显示四个汉字');
            assert.ok(await ranking.locator('[data-slot="table-container"]').evaluate(el => el.scrollWidth <= el.clientWidth));
          }
          assert.deepEqual(f.state.mutations, []);
        } finally { await f.close(); }
      }
      const ordinary = await fixture(false);
      try {
        assert.equal(await ordinary.page.getByLabel('备注', { exact: true }).count(), 0);
        assert.equal(await ordinary.page.getByText('好友识别备注', { exact: true }).count(), 0);
        assert.deepEqual(ordinary.state.adminReads, []);
      } finally { await ordinary.close(); }
    });

    await run('scan history filters task type with date, pagination, logs and reopening on desktop and mobile', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport, viewport.width < 768);
        try {
          f.state.extraDaily.push(...Array.from({ length: 21 }, (_, index) => ({ ...task, id: `weekly-${index}`,
            username: `Weekly_${index}`, mainTask: 'arena_weekly', status: index === 0 ? 'running_daily' : index === 1 ? 'failed' : 'completed',
            completedAt: index < 2 ? null : task.completedAt,
            ...(index === 1 ? { errorCode: 'daily_failed', errorMessage: '日常任务执行失败，请查看执行日志。' } : {}) })),
            { ...task, id: 'raid-today', username: 'Raid_Today', mainTask: 'team_raid', status: 'running_daily', completedAt: null },
            { ...task, id: 'weekly-yesterday', username: 'Weekly_Yesterday', mainTask: 'arena_weekly', requestedAt: '2026-10-07T00:00:00Z' });
          await f.open('近七天扫码情况');
          const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
          const taskPicker = dialog.getByRole('combobox', { name: '任务类型', exact: true });
          const datePicker = dialog.getByRole('combobox', { name: '查看日期', exact: true });
          await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(await taskPicker.innerText(), '刷日常');
          assert.deepEqual(f.state.adminReads, ['/api/admin/daily-tasks?date=2026-10-08&mainTask=daily']);
          assert.doesNotMatch(await dialog.innerText(), /Weekly_/);
          await taskPicker.click();
          assert.deepEqual(await f.page.getByRole('option').allTextContents(), ['刷日常', '刷周胜', '团队副本']);
          await f.page.getByRole('option', { name: '团队副本', exact: true }).click();
          await dialog.getByText('团本进行中', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1),
            '/api/admin/daily-tasks?date=2026-10-08&mainTask=team_raid');
          assert.match(await dialog.innerText(), /Raid_Today/);
          assert.doesNotMatch(await dialog.innerText(), /刷日常中|刷周胜中|Weekly_/);
          await taskPicker.click();
          await f.page.getByRole('option', { name: '刷周胜', exact: true }).click();
          await dialog.getByText('共 21 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?date=2026-10-08&mainTask=arena_weekly');
          assert.match(await dialog.innerText(), /Weekly_0/);
          assert.doesNotMatch(await dialog.innerText(), /Naruto_01|Sasuke_02|Sakura_03|Weekly_Yesterday/);
          await dialog.getByText('刷周胜中', { exact: true }).waitFor();
          const bounds = await dialog.boundingBox();
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
          assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          await mkdir(path.join(repository, '.data/admin-preview'), { recursive: true });
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository,
            `.data/admin-preview/scan-weekly-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await dialog.getByRole('button', { name: 'Weekly_0的日志详情', exact: true }).click();
          const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
          await details.getByText('已加载 3 条', { exact: true }).waitFor();
          await details.getByText('刷周胜中', { exact: true }).waitFor();
          assert.equal(await details.getByText('刷日常中', { exact: true }).count(), 0);
          await details.getByRole('button', { name: '关闭日志详情', exact: true }).click();
          await details.waitFor({ state: 'hidden' });
          await dialog.getByRole('button', { name: 'Weekly_1的日志详情', exact: true }).click();
          await details.getByText('已加载 3 条', { exact: true }).waitFor();
          await details.getByText('失败', { exact: true }).waitFor();
          await details.getByText('决斗场周胜任务执行失败，请查看执行日志。', { exact: true }).waitFor();
          assert.equal(await details.getByText('日常任务执行失败，请查看执行日志。', { exact: true }).count(), 0);
          await details.getByText('错误码：daily_failed', { exact: true }).waitFor();
          await details.getByRole('button', { name: '关闭日志详情', exact: true }).click();
          await details.waitFor({ state: 'hidden' });
          await dialog.getByRole('button', { name: '下一页', exact: true }).click();
          await dialog.getByText('共 21 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?date=2026-10-08&mainTask=arena_weekly');
          await taskPicker.click(); await f.page.getByRole('option', { name: '刷日常', exact: true }).click();
          await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?date=2026-10-08&mainTask=daily');
          assert.equal(await datePicker.innerText(), '2026-10-08（今天）');
          await taskPicker.click(); await f.page.getByRole('option', { name: '刷周胜', exact: true }).click();
          await dialog.getByText('共 21 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          await dialog.getByRole('button', { name: '下一页', exact: true }).click();
          await dialog.getByText('共 21 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          await datePicker.click(); await f.page.getByRole('option', { name: '2026-10-07（昨天）', exact: true }).click();
          await dialog.getByText('2026-10-07 · 1 次申请', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?date=2026-10-07&mainTask=arena_weekly');
          assert.match(await dialog.innerText(), /Weekly_Yesterday/);
          await dialog.getByRole('button', { name: '刷新', exact: true }).click();
          await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?date=2026-10-07&mainTask=arena_weekly');
          await datePicker.click(); await f.page.getByRole('option', { name: '2026-10-06', exact: true }).click();
          await dialog.getByText('这一天没有周胜申请', { exact: true }).waitFor();
          await datePicker.click(); await f.page.getByRole('option', { name: '全部七天', exact: true }).click();
          await dialog.getByText('共 22 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?mainTask=arena_weekly');
          await dialog.getByRole('button', { name: '下一页', exact: true }).click();
          await dialog.getByText('共 22 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          assert.match(await dialog.innerText(), /Weekly_Yesterday/);
          const readsBeforeTypeChange = f.state.adminReads.length;
          await taskPicker.click(); await f.page.getByRole('option', { name: '刷日常', exact: true }).click();
          await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(await datePicker.innerText(), '全部七天');
          assert.deepEqual(f.state.adminReads.slice(readsBeforeTypeChange), ['/api/admin/daily-tasks?mainTask=daily']);
          f.state.extraDaily = [];
          await taskPicker.click(); await f.page.getByRole('option', { name: '刷周胜', exact: true }).click();
          await dialog.getByText('近七天还没有周胜申请', { exact: true }).waitFor();
          await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
          const readsBeforeReopen = f.state.adminReads.length;
          await f.open('近七天扫码情况');
          await dialog.getByText('共 3 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
          assert.equal(await taskPicker.innerText(), '刷日常');
          assert.equal(await datePicker.innerText(), '2026-10-08（今天）');
          assert.deepEqual(f.state.adminReads.slice(readsBeforeReopen), ['/api/admin/daily-tasks?date=2026-10-08&mainTask=daily']);
          assert.deepEqual(f.state.mutations, []);
        } finally { await f.close(); }
      }
    });

    await run('monthly rankings switch metrics/months and fit desktop and mobile', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport);
        try {
          await f.open('月度排行榜');
          const dialog = f.page.getByRole('dialog', { name: '月度排行榜' });
          await dialog.getByRole('cell', { name: 'Naruto_01', exact: true }).waitFor();
          assert.match(await dialog.innerText(), /2 人参与 · 共 42 次申请/);
          assert.match(await dialog.getByRole('row').nth(1).innerText(), /Naruto_01/);
          await dialog.getByRole('button', { name: '日常天数榜' }).click();
          await f.page.waitForFunction(() => document.querySelector('tbody tr')?.textContent?.includes('Sasuke_02'));
          const bounds = await dialog.boundingBox();
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
          assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'ranking must fit without horizontal overflow');
          assert.equal(await dialog.getByRole('button', { name: '日常天数榜' }).getAttribute('aria-pressed'), 'true');
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository, `.data/admin-preview/monthly-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await dialog.getByLabel('统计月份').fill('2020-01');
          await dialog.getByText('这个月还没有日常申请。').waitFor();
          f.state.access = false;
          await dialog.getByRole('button', { name: '刷新', exact: true }).click();
          await dialog.waitFor({ state: 'hidden' });
        } finally { await f.close(); }
      }
    });

    await run('daily tasks default to Beijing today on every open, while date selection resets pagination on desktop and mobile', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport, viewport.width < 768);
        try {
          f.state.extraDaily.push(...Array.from({ length: 21 }, (_, index) => ({ ...task, id: `extra-${index}`, username: `Extra_${index}` })),
            { ...task, id: 'yesterday', username: 'Yesterday_User', requestedAt: '2026-10-07T00:00:00Z', scannedAt: null, completedAt: null, status: 'waiting_scan' });
          await f.open('近七天扫码情况');
          const dialog = f.page.getByRole('dialog', { name: '近七天扫码情况' });
          await dialog.getByText('共 24 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.deepEqual(f.state.adminReads, ['/api/admin/daily-tasks?date=2026-10-08&mainTask=daily'], 'Opening must request today directly without an all-seven-days request');
          const picker = dialog.getByRole('combobox', { name: '查看日期' });
          assert.equal(await picker.innerText(), '2026-10-08（今天）');
          assert.match(await dialog.innerText(), /2026-10-08 · 24 次申请/);
          assert.doesNotMatch(await dialog.innerText(), /Yesterday_User/);
          await dialog.getByRole('button', { name: '下一页', exact: true }).click();
          await dialog.getByText('共 24 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?date=2026-10-08&mainTask=daily');
          await picker.click();
          assert.deepEqual(await f.page.getByRole('option').allTextContents(), ['全部七天', '2026-10-08（今天）', '2026-10-07（昨天）',
            '2026-10-06', '2026-10-05', '2026-10-04', '2026-10-03', '2026-10-02']);
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository, `.data/admin-preview/date-picker-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await f.page.getByRole('option', { name: '2026-10-07（昨天）', exact: true }).click();
          await dialog.getByText('2026-10-07 · 1 次申请', { exact: true }).waitFor();
          assert.match(f.state.adminReads.at(-1), /^\/api\/admin\/daily-tasks\?date=2026-10-07&mainTask=daily$/);
          assert.match(await dialog.innerText(), /Yesterday_User/);
          assert.doesNotMatch(await dialog.innerText(), /Naruto_01|Sakura_03|Extra_/);
          assert.equal(await dialog.getByRole('button', { name: '下一页', exact: true }).isDisabled(), true);
          await dialog.getByRole('button', { name: '刷新', exact: true }).click();
          await f.page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null);
          assert.match(f.state.adminReads.at(-1), /date=2026-10-07&mainTask=daily$/);
          assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
          await f.page.screenshot({ animations: 'disabled', path: path.join(repository, `.data/admin-preview/daily-filtered-${viewport.width < 768 ? 'mobile' : 'desktop'}.png`) });
          await picker.click(); await f.page.getByRole('option', { name: '2026-10-06', exact: true }).click();
          await dialog.getByText('这一天没有日常申请', { exact: true }).waitFor();
          await picker.click(); await f.page.getByRole('option', { name: '全部七天', exact: true }).click();
          await dialog.getByText('共 25 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?mainTask=daily');
          await dialog.getByRole('button', { name: '下一页', exact: true }).click();
          await dialog.getByText('共 25 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
          assert.match(await dialog.innerText(), /Yesterday_User/);
          assert.equal(f.state.adminReads.filter(path => path.startsWith('/api/admin/daily-tasks?')).at(-1), '/api/admin/daily-tasks?mainTask=daily');
          await dialog.getByRole('button', { name: 'Close', exact: true }).click();
          await dialog.waitFor({ state: 'hidden' });
          const readsBeforeReopen = f.state.adminReads.length;
          await f.open('近七天扫码情况');
          await dialog.getByText('共 24 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
          assert.equal(await picker.innerText(), '2026-10-08（今天）');
          assert.deepEqual(f.state.adminReads.slice(readsBeforeReopen), ['/api/admin/daily-tasks?date=2026-10-08&mainTask=daily'], 'Reopening resets both date and page before requesting data');
          assert.deepEqual(f.state.mutations, []);
        } finally { await f.close(); }
      }
    });

    await run('daily table has a separate log column and every task state opens real logs only on click', async () => {
      const f = await fixture();
      try {
        const statuses = { queued: '排队中', starting_emulator: '启动模拟器', opening_game: '打开游戏', preparing_qr: '生成二维码',
          waiting_scan: '等待扫码', finishing_login: '进入游戏', interrupted: '已中断', expired: '已过期', unavailable: '执行记录不可用' };
        f.state.extraDaily.push(...Object.entries(statuses).map(([status], index) => ({ ...task, id: `status-${index}`, username: `State_${status}`, status })));
        const literal = '<img src="unsafe-log-image" onerror="window.unsafeLog=true">';
        f.state.detailResponse.logs.push({ id: '1003-0', time: task.requestedAt, level: 'INFO', message: literal });
        await f.open('近七天扫码情况');
        const list = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await list.getByRole('cell', { name: user.username, exact: true }).waitFor();
        assert.deepEqual(await list.getByRole('columnheader').allTextContents(), ['用户', '登录渠道', '申请时间', '扫描完成时间', '脚本执行完成时间', '任务状态', '操作']);
        assert.match(await list.innerText(), /08:02:00/); assert.match(await list.innerText(), /08:30:00/);
        assert.equal(await list.getByRole('button', { name: /的日志详情$/ }).count(), 12);
        await mkdir(path.join(repository, '.data/admin-preview'), { recursive: true });
        await f.page.screenshot({ animations: 'disabled', path: path.join(repository, '.data/admin-preview/task-log-column-desktop.png') });
        const triggers = [[user.username, '已完成'], ['Sasuke_02', '刷日常中'], ['Sakura_03', '失败'],
          ...Object.entries(statuses).map(([status, label]) => [`State_${status}`, label])];
        await list.getByRole('button', { name: 'Sakura_03的日志详情', exact: true }).hover();
        assert.equal(f.state.adminReads.some(path => path.includes('/logs?')), false, 'Opening or hovering the list must not fetch any logs');
        for (const [username, label] of triggers) {
          await list.getByRole('button', { name: `${username}的日志详情`, exact: true }).click();
          const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
          await details.getByRole('listitem').last().waitFor();
          await details.getByText(label, { exact: true }).waitFor();
          assert.equal(await details.getByRole('listitem').count(), 4);
          assert.match(await details.innerText(), /INFO/); assert.match(await details.innerText(), /WARNING/); assert.match(await details.innerText(), /ERROR/);
          assert.equal(await details.getByText(literal, { exact: true }).isVisible(), true);
          assert.equal(await details.locator('img').count(), 0, 'Log text never becomes HTML');
          if (!['失败', '已中断', '已过期'].includes(label)) assert.doesNotMatch(await details.innerText(), /日常任务执行失败|失败步骤|未记录具体错误原因/);
          await details.getByRole('button', { name: '关闭日志详情' }).click();
          await details.waitFor({ state: 'hidden' });
          assert.equal(await list.isVisible(), true);
        }
        f.state.failDaily = true;
        await list.getByRole('button', { name: '刷新', exact: true }).click();
        await list.getByRole('alert').waitFor();
        assert.equal(await list.getByRole('cell', { name: user.username, exact: true }).count(), 1);
        assert.deepEqual(f.state.mutations, []);
      } finally { await f.close(); }
    });

    await run('confirmed daily completion stays completed when raw logs report a later worker timeout on desktop and mobile', async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const f = await fixture(true, viewport, viewport.width < 768);
        try {
          const confirmed = { ...task, id: 'confirmed-daily', username: 'Confirmed_Daily',
            errorCode: 'daily_timeout', errorMessage: '首次秘境已完成，后续 worker 进程超时。' };
          const timeout = { errorCode: 'daily_timeout', errorMessage: '日常任务执行超时，请查看执行日志。' };
          const errorLog = 'daily_timeout：首次秘境完成后，worker 执行超时。';
          f.state.extraDaily.push(confirmed);
          f.state.failureDetails = timeout;
          f.state.detailResponse.status = 'failed';
          f.state.detailResponse.errorCode = timeout.errorCode;
          f.state.detailResponse.errorMessage = timeout.errorMessage;
          f.state.detailResponse.logs = [
            { id: '1000-0', time: task.completedAt, level: 'INFO', message: '首次秘境已完成。' },
            { id: '1001-0', time: '2026-10-08T00:31:00.000Z', level: 'ERROR', message: errorLog },
          ];
          await f.open('近七天扫码情况');
          const list = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
          const completedRow = (viewport.width < 768
            ? list.getByRole('list', { name: '近七天任务列表' }).getByRole('listitem')
            : list.getByRole('row')).filter({ hasText: confirmed.username });
          await completedRow.getByText('已完成', { exact: true }).waitFor();
          await completedRow.getByRole('button', { name: `${confirmed.username}的日志详情`, exact: true }).click();
          const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
          await details.getByText('已加载 2 条', { exact: true }).waitFor();
          await details.getByText('已完成', { exact: true }).waitFor();
          assert.equal(await details.getByText('失败', { exact: true }).count(), 0,
            'A saved daily completion is not replaced by the raw worker failure');
          assert.equal(await details.getByText(confirmed.errorMessage, { exact: true }).count(), 0);
          assert.equal(await details.getByText('错误码：daily_timeout', { exact: true }).count(), 0);
          assert.equal(await details.getByText(errorLog, { exact: true }).isVisible(), true,
            'The original ERROR log remains available after daily completion');
          assert.match(await details.getByRole('listitem').last().innerText(), /ERROR/);
          await details.getByRole('button', { name: '关闭日志详情' }).click();
          await details.waitFor({ state: 'hidden' });

          await list.getByRole('button', { name: 'Sakura_03的日志详情', exact: true }).click();
          await details.getByText('已加载 2 条', { exact: true }).waitFor();
          await details.getByText('失败', { exact: true }).waitFor();
          assert.equal(await details.getByText('已完成', { exact: true }).count(), 0,
            'A task without confirmed daily completion still shows its genuine failure');
          assert.equal(await details.getByText(timeout.errorMessage, { exact: true }).isVisible(), true);
          assert.equal(await details.getByText('错误码：daily_timeout', { exact: true }).isVisible(), true);
          assert.equal(await details.getByText(errorLog, { exact: true }).isVisible(), true);
          assert.deepEqual(f.state.mutations, []);
        } finally { await f.close(); }
      }
    });

    await run('log details append late records using only after and preserve previous logs through retry', async () => {
      const f = await fixture();
      let release;
      try {
        f.state.detailResponse.logs = Array.from({ length: 105 }, (_, index) => ({ id: `${index + 1}-0`, time: task.requestedAt, level: 'INFO', message: `分页日志 ${index + 1}` }));
        await f.open('近七天扫码情况');
        const list = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        const trigger = list.getByRole('button', { name: `${user.username}的日志详情`, exact: true });
        await trigger.click();
        const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
        await details.getByText('已加载 100 条', { exact: true }).waitFor();
        const reads = () => f.state.adminReads.filter(path => path.includes('/logs?'));
        assert.equal(reads().length, 1, 'Opening reads one page only');
        assert.match(reads()[0], /\/logs\?after=0-0$/);
        assert.equal(await list.locator('[aria-busy="true"]').count(), 0, 'Log reads never keep the task list loading');
        assert.equal(await details.getByRole('button', { name: /^(继续读取|读取日志)$/ }).count(), 0);
        await details.getByText('继续向下滚动可刷新日志', { exact: true }).waitFor();
        const scroll = details.getByRole('region', { name: '任务执行日志', exact: true });
        await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await f.page.screenshot({ animations: 'disabled', path: path.join(repository, '.data/admin-preview/task-log-pagination-desktop.png') });
        f.state.detailResponse.logs.push({ id: '106-0', time: task.requestedAt, level: 'INFO', message: '后来追加的新日志' });
        f.state.moreGate = new Promise(done => { release = done; });
        const requested = f.page.waitForRequest(/\/logs\?after=100-0$/);
        await scroll.hover(); await f.page.mouse.wheel(0, 300); await requested;
        assert.equal(await details.getByRole('listitem').count(), 100, 'Existing logs stay mounted while the next page loads');
        f.state.detailStatus = 503; release(); f.state.moreGate = null;
        await details.getByRole('alert').waitFor();
        assert.equal(await details.getByRole('listitem').count(), 100);
        f.state.detailStatus = 200;
        await details.getByRole('button', { name: '重试读取' }).click();
        await details.getByText('已加载 106 条', { exact: true }).waitFor();
        assert.equal(await details.getByRole('listitem').count(), 106);
        assert.equal(await details.getByText('分页日志 1', { exact: true }).count(), 1);
        assert.equal(await details.getByText('后来追加的新日志', { exact: true }).count(), 1);
        assert.equal(await details.getByRole('button', { name: /^(继续读取|读取日志)$/ }).count(), 0);
        await details.getByText('继续向下滚动可刷新日志', { exact: true }).waitFor();
        assert.equal(reads()[1], reads()[2], 'Retry uses the same successful cursor');
        assert.match(reads()[1], /after=100-0$/);
        await details.getByRole('button', { name: '关闭日志详情' }).click();
        await details.waitFor({ state: 'hidden' });
        await trigger.click();
        await details.getByText('已加载 100 条', { exact: true }).waitFor();
        await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await scroll.focus(); await f.page.keyboard.press('PageDown');
        await details.getByText('已加载 106 条', { exact: true }).waitFor();
        await details.getByText('后来追加的新日志', { exact: true }).waitFor();
        assert.deepEqual(f.state.mutations, []);
      } finally { release?.(); await f.close(); }
    });

    await run('bottom gestures read again after an empty page without hover or automatic loops', async () => {
      for (const touch of [false, true]) {
        const f = await fixture(true, touch ? { width: 390, height: 844 } : { width: 1280, height: 900 }, touch);
        try {
          f.state.detailResponse.logs = [];
          await f.open('近七天扫码情况');
          await f.page.getByRole('button', { name: `${user.username}的日志详情`, exact: true }).click();
          const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
          const scroll = details.getByRole('region', { name: '任务执行日志', exact: true });
          await details.getByText('暂无已保留的执行日志，记录可能尚未上报或已过期。', { exact: true }).waitFor();
          assert.equal(await details.getByRole('button', { name: /^(继续读取|读取日志)$/ }).count(), 0);
          await details.getByText('继续向下滚动可刷新日志', { exact: true }).waitFor();
          const reads = () => f.state.adminReads.filter(path => path.includes('/logs?'));
          await scroll.hover(); await f.page.waitForTimeout(850);
          assert.equal(reads().length, 1, 'Open, hover and empty results do not trigger loops');
          assert.equal(await scroll.evaluate(element => element.scrollHeight <= element.clientHeight), true);
          if (touch) {
            const box = await scroll.boundingBox();
            const cdp = await f.context.newCDPSession(f.page);
            const x = box.x + box.width / 2, y = box.y + box.height / 2;
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 60 }] });
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await cdp.detach();
          } else await f.page.mouse.wheel(0, 300);
          await f.page.waitForFunction(() => document.querySelector('[role="dialog"] [role="region"]') !== null);
          await f.page.waitForTimeout(850);
          assert.equal(reads().length, 2, 'The same empty cursor can be read on a new downward gesture');
          f.state.detailResponse.logs = [{ id: '1-0', time: task.requestedAt, level: 'INFO', message: '迟到日志' }];
          await scroll.focus(); await f.page.keyboard.press('PageDown');
          await details.getByText('迟到日志', { exact: true }).waitFor();
          assert.equal(reads().length, 3);
          await f.page.waitForTimeout(850); assert.equal(reads().length, 3);
          assert(reads().every(path => !path.includes('snapshot')));
        } finally { await f.close(); }
      }
    });

    await run('log details reject another task, show honest empty state and close on lost admin access', async () => {
      const f = await fixture();
      try {
        await f.open('近七天扫码情况');
        const list = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        const trigger = list.getByRole('button', { name: 'Sakura_03的日志详情', exact: true });
        f.state.detailIdentityOverride = 'another-task';
        await trigger.click();
        const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
        await details.getByRole('alert').waitFor();
        assert.doesNotMatch(await details.innerText(), /VisualError/);
        await f.page.keyboard.press('Escape'); await details.waitFor({ state: 'hidden' });
        assert.equal(await list.isVisible(), true);
        assert.equal(await trigger.evaluate(element => document.activeElement === element), true);
        f.state.detailIdentityOverride = null;
        f.state.detailResponse.logs = [];
        await trigger.click();
        await details.getByText('暂无已保留的执行日志，记录可能尚未上报或已过期。', { exact: true }).waitFor();
        assert.equal(await details.getByRole('button', { name: /^(继续读取|读取日志)$/ }).count(), 0);
        await details.getByText('继续向下滚动可刷新日志', { exact: true }).waitFor();
        await details.getByRole('button', { name: '关闭日志详情' }).click();
        await details.waitFor({ state: 'hidden' });
        f.state.access = false;
        await trigger.click();
        await list.waitFor({ state: 'hidden' }); await details.waitFor({ state: 'hidden' });
        assert.equal(await f.page.getByRole('tooltip').count(), 0);
      } finally { await f.close(); }
    });

    await run('long desktop logs scroll inside the dialog while the close button remains fixed', async () => {
      const f = await fixture();
      try {
        f.state.detailResponse.logs = Array.from({ length: 10 }, (_, index) => ({ id: `1000-${index}`, time: task.requestedAt,
          level: index === 9 ? 'ERROR' : 'WARNING', message: `记录 ${index + 1}：${'装备材料识别失败，重新截图后重试。'.repeat(10)}` }));
        f.state.detailResponse.truncated = true;
        await f.open('近七天扫码情况');
        await f.page.getByRole('button', { name: 'Sakura_03的日志详情', exact: true }).click();
        const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
        await details.getByText('执行日志', { exact: true }).waitFor();
        await details.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
        const scroll = details.getByRole('region', { name: '任务执行日志', exact: true });
        assert.ok(await scroll.evaluate(element => element.scrollHeight > element.clientHeight));
        const close = details.getByRole('button', { name: '关闭日志详情' });
        const before = await close.boundingBox();
        await scroll.hover(); await f.page.mouse.wheel(0, 300);
        await f.page.waitForFunction(() => (document.querySelector('[data-slot="task-log-details-scroll"]')?.scrollTop ?? 0) > 0);
        assert.deepEqual(await close.boundingBox(), before);
        assert.equal(await details.isVisible(), true);
      } finally { await f.close(); }
    });

    await run('touch tasks all have log buttons and long logs scroll with a fixed close button in every orientation', async () => {
      for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 430, height: 932 }, { width: 844, height: 390 }]) {
        const f = await fixture(true, viewport, true);
        try {
          f.state.detailResponse.logs = Array.from({ length: 10 }, (_, index) => ({ id: `1000-${index}`, time: task.requestedAt,
            level: index === 9 ? 'ERROR' : 'WARNING', message: `记录 ${index + 1}：${'request_id=long_unbroken_token_'.repeat(12)}` }));
          f.state.detailResponse.truncated = true;
          await f.open('近七天扫码情况');
          const list = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
          const trigger = list.getByRole('button', { name: 'Sakura_03的日志详情', exact: true });
          await trigger.waitFor();
          assert.equal(await list.getByRole('button', { name: /的日志详情$/ }).count(), 3);
          if (viewport.width < 768) {
            assert.equal(await list.getByRole('table').count(), 0);
            assert.equal(await list.getByRole('list', { name: '近七天任务列表' }).getByRole('listitem').count(), 3);
          }
          assert.equal(await list.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          assert.equal(f.state.adminReads.some(path => path.includes('/logs?')), false);
          await trigger.scrollIntoViewIfNeeded();
          assert.ok((await trigger.boundingBox()).height >= 44);
          await trigger.tap();
          const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
          await details.getByText('已加载 10 条', { exact: true }).waitFor();
          await details.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
          const box = await details.boundingBox();
          assert.ok(box.x >= -1 && box.x + box.width <= viewport.width + 1);
          assert.ok(box.y >= -1 && box.y + box.height <= viewport.height + 1);
          const scroll = details.getByRole('region', { name: '任务执行日志', exact: true });
          assert.equal(await scroll.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          assert.equal(await scroll.evaluate(element => element.scrollHeight > element.clientHeight), true);
          const close = details.getByRole('button', { name: '关闭日志详情' });
          const closeBox = await close.boundingBox();
          assert.ok(closeBox.height >= 44 && closeBox.width >= 44);
          const area = await scroll.boundingBox();
          const cdp = await f.context.newCDPSession(f.page);
          const x = area.x + area.width / 2, start = area.y + area.height * .8, end = area.y + area.height * .2;
          // 模拟拖动后停住再松手，避免瞬间连续发事件触发惯性滚动，吞掉下一次关闭操作。
          const startTime = Date.now() / 1000 - 1;
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', timestamp: startTime, touchPoints: [{ x, y: start }] });
          for (let step = 1; step <= 8; step++) {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', timestamp: startTime + step * .08,
              touchPoints: [{ x, y: start + (end - start) * step / 8 }] });
          }
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: startTime + .9, touchPoints: [] });
          await f.page.waitForFunction(() => (document.querySelector('[data-slot="task-log-details-scroll"]')?.scrollTop ?? 0) > 0);
          await cdp.detach();
          if (viewport.width === 390 || viewport.width === 844) await f.page.screenshot({ animations: 'disabled',
            path: path.join(repository, `.data/admin-preview/task-log-mobile-${viewport.width === 844 ? 'landscape' : 'portrait'}.png`) });
          assert.deepEqual(await close.boundingBox(), closeBox, 'Close remains fixed after touch scrolling, including landscape');
          await close.tap(); await details.waitFor({ state: 'hidden' });
          assert.equal(await list.isVisible(), true);
          assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
          assert.deepEqual(f.state.mutations, []);
        } finally { await f.close(); }
      }
    });

    await run('mobile log details retry read errors and dismiss after permission loss', async () => {
      const f = await fixture(true, { width: 390, height: 844 }, true);
      try {
        f.state.detailStatus = 503;
        await f.open('近七天扫码情况');
        const list = f.page.getByRole('dialog', { name: '近七天扫码情况', exact: true });
        await list.getByRole('button', { name: 'Sakura_03的日志详情', exact: true }).tap();
        const details = f.page.getByRole('dialog', { name: '日志详情', exact: true });
        await details.getByRole('alert').waitFor();
        f.state.detailStatus = 200;
        await details.getByRole('button', { name: '重试读取' }).tap();
        await details.getByText('已加载 3 条', { exact: true }).waitFor();
        await details.getByRole('button', { name: '关闭日志详情' }).tap(); await details.waitFor({ state: 'hidden' });
        f.state.access = false;
        await list.getByRole('button', { name: 'Sakura_03的日志详情', exact: true }).tap();
        await list.waitFor({ state: 'hidden' }); await details.waitFor({ state: 'hidden' });
      } finally { await f.close(); }
    });

    await run('create, inspect, search, edit and delete users with shadcn dialogs', async () => {
      const f = await fixture();
      try {
        await f.open('用户管理');
        const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
        await list.getByRole('cell', { name: user.username, exact: true }).waitFor();
        assert.equal(await list.getByRole('button', { name: `删除 ${admin.username}`, exact: true }).isDisabled(), true);
        await f.page.screenshot({ path: path.join(repository, '.data/admin-preview/users-desktop.png') });
        await list.getByRole('button', { name: '新增用户', exact: true }).click();
        const create = f.page.getByRole('dialog', { name: '新增用户', exact: true });
        await create.getByLabel('用户名', { exact: true }).fill('New_User'); await create.getByLabel('登录密码', { exact: true }).fill('fixture-password');
        await create.getByRole('button', { name: '创建用户', exact: true }).click();
        await list.getByRole('cell', { name: 'New_User', exact: true }).waitFor();
        assert.equal(f.state.mutations.at(-1).method, 'POST');
        assert.deepEqual(f.state.mutations.at(-1).body, { username: 'New_User', note: '', password: 'fixture-password', isAdmin: false, isInvalid: false });
        await list.getByRole('button', { name: '查看 New_User', exact: true }).click();
        const view = f.page.getByRole('dialog', { name: '查看用户', exact: true });
        await view.getByLabel('用户名', { exact: true }).waitFor();
        assert.equal(await view.getByLabel('用户名', { exact: true }).inputValue(), 'New_User');
        assert.equal(await view.locator('input[type="password"]').count(), 0);
        await view.getByRole('button', { name: '关闭', exact: true }).click();
        await list.getByRole('button', { name: '编辑 New_User', exact: true }).click();
        const edit = f.page.getByRole('dialog', { name: '编辑用户', exact: true });
        await edit.getByLabel('用户名', { exact: true }).fill('Edited_User');
        await edit.getByLabel('账号状态', { exact: true }).click(); await f.page.getByRole('option', { name: '停用', exact: true }).click();
        await edit.getByRole('button', { name: '保存修改', exact: true }).click();
        await list.getByRole('cell', { name: 'Edited_User', exact: true }).waitFor();
        assert.equal(f.state.mutations.at(-1).body.password, ''); assert.equal(f.state.mutations.at(-1).body.isInvalid, true);
        await list.getByRole('textbox', { name: '搜索用户名或备注', exact: true }).fill('Edited');
        await list.getByRole('button', { name: '搜索', exact: true }).click();
        await list.getByText('共 1 条 · 第 1 页 / 1 页', { exact: true }).waitFor();
        await list.getByRole('button', { name: '删除 Edited_User', exact: true }).click();
        const confirmation = f.page.getByRole('alertdialog');
        await confirmation.getByRole('button', { name: '取消', exact: true }).click();
        assert.equal(f.state.mutations.filter(value => value.method === 'DELETE').length, 0);
        await list.getByRole('button', { name: '删除 Edited_User', exact: true }).click();
        await confirmation.getByRole('button', { name: '确认删除', exact: true }).click();
        await list.getByText('没有匹配的用户', { exact: true }).waitFor();
        assert.equal(f.state.mutations.at(-1).method, 'DELETE');
      } finally { await f.close(); }
    });

    await run('ordinary users cannot see admin menu or initiate administrator reads', async () => {
      const f = await fixture(false);
      try { assert.equal(await f.page.getByRole('button', { name: '管理员', exact: true }).count(), 0); assert.deepEqual(f.state.adminReads, []); }
      finally { await f.close(); }
    });

    await run('pagination exposes all users and closing a modal restores menu focus', async () => {
      const f = await fixture();
      try {
        f.state.users.push(...Array.from({ length: 21 }, (_, index) => ({ ...user, id: `user-${index}`, username: `Extra_${index}` })));
        await f.open('用户管理'); const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
        await list.getByText('共 23 条 · 第 1 页 / 2 页', { exact: true }).waitFor();
        assert.equal(await list.getByRole('row').count(), 21);
        await list.getByRole('button', { name: '下一页', exact: true }).click();
        await list.getByText('共 23 条 · 第 2 页 / 2 页', { exact: true }).waitFor();
        assert.equal(await list.getByRole('row').count(), 4);
        await f.page.keyboard.press('Escape'); await list.waitFor({ state: 'hidden' });
        assert.equal(await f.page.getByRole('button', { name: '管理员', exact: true }).evaluate(element => element === document.activeElement), true);
      } finally { await f.close(); }
    });

    await run('duplicate usernames keep create form open with a useful error; self edit disables role and state', async () => {
      const f = await fixture();
      try {
        await f.open('用户管理'); const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
        await list.getByRole('cell', { name: user.username, exact: true }).waitFor();
        await list.getByRole('button', { name: '新增用户', exact: true }).click();
        const create = f.page.getByRole('dialog', { name: '新增用户', exact: true });
        await create.getByLabel('用户名', { exact: true }).fill(user.username); await create.getByLabel('登录密码', { exact: true }).fill('fixture-password');
        await create.getByRole('button', { name: '创建用户', exact: true }).click(); await create.getByRole('alert').waitFor();
        assert.match(await create.getByRole('alert').innerText(), /该用户名已被注册/);
        await create.getByRole('button', { name: '取消', exact: true }).click();
        await list.getByRole('button', { name: `编辑 ${admin.username}`, exact: true }).click();
        const edit = f.page.getByRole('dialog', { name: '编辑用户', exact: true }); await edit.getByLabel('用户名', { exact: true }).waitFor();
        assert.equal(await edit.getByLabel('用户角色', { exact: true }).isDisabled(), true);
        assert.equal(await edit.getByLabel('账号状态', { exact: true }).isDisabled(), true);
      } finally { await f.close(); }
    });

    await run('losing admin access closes the list and clears sensitive data', async () => {
      const f = await fixture();
      try {
        await f.open('用户管理'); const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
        await list.getByRole('cell', { name: user.username, exact: true }).waitFor();
        f.state.access = false; await list.getByRole('button', { name: '刷新', exact: true }).click();
        await list.waitFor({ state: 'hidden' }); await f.page.getByRole('button', { name: '管理员', exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await f.page.getByRole('cell', { name: user.username, exact: true }).count(), 0);
      } finally { await f.close(); }
    });

    await run('mobile user rows and editor remain within viewport', async () => {
      const f = await fixture(true, { width: 390, height: 844 });
      try {
        await f.open('用户管理'); const list = f.page.getByRole('dialog', { name: '用户管理', exact: true });
        await list.getByRole('cell', { name: user.username, exact: true }).waitFor();
        const bounds = await list.boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
        await f.page.screenshot({ path: path.join(repository, '.data/admin-preview/users-mobile.png') });
        await list.getByRole('button', { name: '新增用户', exact: true }).click();
        const editor = f.page.getByRole('dialog', { name: '新增用户', exact: true }); await editor.getByLabel('用户名', { exact: true }).waitFor();
        const editBounds = await editor.boundingBox(); assert.ok(editBounds.x >= 0 && editBounds.x + editBounds.width <= 390);
        await f.page.screenshot({ path: path.join(repository, '.data/admin-preview/editor-mobile.png') });
      } finally { await f.close(); }
    });
  } finally { await browser?.close(); await server.close(); await rmdir(envDir); }
});
