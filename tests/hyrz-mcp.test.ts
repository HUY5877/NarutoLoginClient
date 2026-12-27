import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { createApp, type Dependencies } from '../src/server/app.js';
import { loadConfig } from '../src/server/config.js';
import { ApiError } from '../src/server/errors.js';
import { McpQqBindingService, PgMcpQqBindingStore, type McpQqBindingPool } from '../src/server/mcp/mcp-qq-bindings.js';
import { PgQqRobotBindingStore } from '../src/server/mcp/qq-robot-bindings.js';

const userId = '10000000-0000-4000-8000-000000000001';
const otherUserId = '10000000-0000-4000-8000-000000000002';
const taskId = '20000000-0000-4000-8000-000000000001';
const requestId = '30000000-0000-4000-8000-000000000001';
const secret = 'fixture-backend-only-key-1234567890123456';
const token = 'A'.repeat(43);
const bindingCode = 'aB_12-CD34ef56Gh78ij90Kl';
const config = loadConfig({ HYRZ_MCP_TOKEN: secret, HYRZ_PUBLIC_URL: 'https://site.example' });
const task = { id: taskId, status: 'queued', simulation: true, createdAt: '2026-11-06T00:00:00.000Z',
  expiresAt: '2099-11-06T00:05:00.000Z', loginType: 'ios_wechat',
  userOptions: { mainTask: 'daily', equipmentStamina: false, secretRealmMode: 'skip' } } as const;

function dependencies() {
  return {
    auth: { getUser: async (value: string) => value === 'fixture.cookie.signature' ? { id: userId, username: '测试账号', isAdmin: false } : null },
    events: { create: async () => task, getForUser: async () => task, recordStatus: async () => {} },
    storage: { exists: async () => false, read: async () => null },
    mcpBindings: {
      bind: async (qq: string) => ({ qq, userId }),
      getStatus: async () => ({ enabled: true, binding: null, challenge: null }),
      createChallenge: async () => ({ id: taskId, code: bindingCode, expiresAt: '2099-11-06T00:05:00.000Z' }),
      create: async (qq: string) => ({ qq, bindingUrl: `https://site.example/#mcp-bind=${token}`, expiresAt: '2099-11-06T00:05:00.000Z' }),
      preview: async () => ({ qq: '123456789', expiresAt: '2099-11-06T00:05:00.000Z' }),
      confirm: async (id: string) => ({ qq: '123456789', userId: id, boundAt: '2026-11-06T00:00:00.000Z' }),
      resolve: async (qq: string) => ({ qq, userId }),
      unbind: async (id: string) => ({ userId: id, status: 'unbound' }),
      resolveRobot: async (qq: string) => ({ qq, userId }),
      unbindRobot: async (id: string) => ({ userId: id, status: 'unbound' }),
      assertActiveUser: async () => {},
      assertRobotBoundUser: async () => {},
    },
  } as unknown as Dependencies;
}

async function fixture(t: TestContext, deps = dependencies(), appConfig = config, trustProxy = false) {
  const app = createApp(appConfig, deps);
  if (trustProxy) app.set('trust proxy', 1);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await app.locals.closeHyrzMcp?.();
  });
  const address = server.address(); assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('凭网站码绑定不需要额外网站Cookie、网站地址或确认链接', async t => {
  const deps = dependencies();
  const received: string[] = [];
  deps.mcpBindings!.bind = async qq => { received.push(qq); return { qq, userId }; };
  deps.mcpBindings!.create = async () => { throw new Error('不能创建待确认链接'); };
  deps.auth.getUser = async () => { throw new Error('MCP绑定不能要求网站登录'); };
  const base = await fixture(t, deps, loadConfig({ HYRZ_MCP_TOKEN: secret }));
  const results = await Promise.all(Array.from({ length: 3 }, () => call(base, 'bind_qq', { qq: '123456789', bindingCode })));
  assert.deepEqual(received, ['123456789', '123456789', '123456789']);
  assert.deepEqual(results, Array.from({ length: 3 }, () => ({ qq: '123456789', userId })));
});

test('直接绑定在新旧MCP协议和反代连接下返回同一用户而非链接', async t => {
  const deps = dependencies();
  const base = await fixture(t, deps, loadConfig({ HYRZ_MCP_TOKEN: secret }), true);
  for (const version of ['2026-07-28', '2025-11-25']) {
    const results = await Promise.all(['https', 'http'].map(protocol =>
      call(base, 'bind_qq', { qq: '123456789', bindingCode }, { 'X-Forwarded-Proto': protocol,
        'X-Forwarded-Host': 'untrusted.example', 'MCP-Protocol-Version': version })));
    assert.deepEqual(results, [{ qq: '123456789', userId }, { qq: '123456789', userId }]);
  }
});

async function payload(response: Response): Promise<Record<string, any>> {
  const text = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    return data.find(value => value.result || value.error) ?? {};
  }
  return text ? JSON.parse(text) : {};
}

async function rpc(base: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const version = headers['MCP-Protocol-Version'] ?? '2026-07-28';
  const envelope = version === '2026-07-28' ? { _meta: {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1.0.0' },
  } } : {};
  return fetch(`${base}/api/mcp`, { method: 'POST', headers: {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    'Mcp-Method': method, ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name }
      : typeof params.uri === 'string' ? { 'Mcp-Name': params.uri } : {}),
    Authorization: `Bearer ${secret}`, 'MCP-Protocol-Version': '2026-07-28', ...headers,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, ...envelope } }) });
}

async function call(base: string, name: string, args: unknown, headers: Record<string, string> = {}) {
  const response = await rpc(base, 'tools/call', { name, arguments: args }, headers);
  const body = await payload(response);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert(body.result, JSON.stringify(body));
  const output = body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
  // Mastra advertises legacy union outputs as object-shaped {result: ...} schemas.
  return output.result ?? output;
}

test('MCP无码绑定在新旧协议下均被拒绝，不提交到绑定服务', async t => {
  const deps = dependencies(); let submitted = 0;
  deps.mcpBindings!.bind = async qq => { submitted++; return { qq, userId }; };
  const base = await fixture(t, deps);
  for (const version of ['2026-07-28', '2025-11-25']) {
    const response = await payload(await rpc(base, 'tools/call', {
      name: 'bind_qq', arguments: { qq: '123456789' },
    }, { 'MCP-Protocol-Version': version }));
    assert.equal(response.result.isError, true);
  }
  assert.equal(submitted, 0);
});

test('hyrz skill通过新旧MCP资源读取，正文来自服务端技能目录', async t => {
  const base = await fixture(t);
  const uri = 'skill://hyrz-service/SKILL.md';
  for (const version of ['2026-07-28', '2025-11-25']) {
    const headers = { 'MCP-Protocol-Version': version };
    const listed = await payload(await rpc(base, 'resources/list', {}, headers));
    assert(Array.isArray(listed.result?.resources), JSON.stringify(listed));
    const skill = listed.result.resources.find((resource: { uri: string }) => resource.uri === uri);
    assert(skill, 'hyrz skill must be discoverable without a local installation');
    assert.equal(skill.name, 'hyrz-service');
    assert.equal(skill.mimeType, 'text/markdown');
    const response = await rpc(base, 'resources/read', { uri }, headers);
    const body = await payload(response);
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result.contents.length, 1);
    assert.equal(body.result.contents[0].uri, uri);
    assert.equal(body.result.contents[0].mimeType, 'text/markdown');
    assert.equal(body.result.contents[0].text,
      await readFile(new URL('../src/server/mcp/skills/hyrz-service/SKILL.md', import.meta.url), 'utf8'));
    assert.match(body.result.contents[0].text, /name: hyrz-service/);
    assert.match(body.result.contents[0].text, /get_qrcode_status/);
    assert.match(body.result.contents[0].text, /refresh_qrcode\(\{userId,taskId\}\)/);
    assert.match(body.result.contents[0].text, /明确要求[^\n]*刷新[^\n]*本人/);
    assert.match(body.result.contents[0].text, /cancel_application\(\{userId,taskId\}\)/);
    assert.match(body.result.contents[0].text, /本人明确要求取消[^\n]*日常任务[^\n]*决斗场周胜[^\n]*10 分钟/);
    // 群聊本人扫码流程必须经远端资源下发，避免客户端读到旧的仅凭码绑定规则。
    assert.match(body.result.contents[0].text, /群聊或私聊[^\n]*明确[^\n]*扫码[^\n]*授权/);
    assert.match(body.result.contents[0].text, /MCP_QQ_NOT_BOUND[^\n]*网站[^\n]*绑定/);
    assert.match(body.result.contents[0].text, /可信 QQ 转发层[^\n]*私发[^\n]*实际[^\n]*发送结果/);
    assert.match(body.result.contents[0].text, /sandbox_mode="read-only"[^\n]*approval_policy="never"/);
    assert.doesNotMatch(body.result.contents[0].text, /提示本人转到私聊继续|suggest|on-request/);
    assert.doesNotMatch(body.result.contents[0].text, /C:\/Users\/|C:\\Users\\/);
    assert.doesNotMatch(body.result.contents[0].text, /https?:\/\/(?:test\.)?huy1\.site|当前接入测试站|先登录测试站/);
    assert.match(body.result.contents[0].text, /同一个 MCP[^\n]*hyrz:\/\/service\/site-info[^\n]*websiteUrl/);
  }
});

test('hyrz skill在初始化中仅提示先读资源，提供七个业务工具', async t => {
  const base = await fixture(t);
  const initialized = await payload(await rpc(base, 'initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'skill-fixture', version: '1.0.0' } }, { 'MCP-Protocol-Version': '2025-11-25' }));
  const instructions = initialized.result?.instructions;
  assert.equal(typeof instructions, 'string');
  assert.match(instructions, /skill:\/\/hyrz-service\/SKILL\.md/);
  assert.match(instructions, /hyrz/);
  assert(instructions.length <= 160, 'business workflow belongs in SKILL.md, not the server instructions');
  assert(initialized.result.capabilities.resources);
  const catalog = await payload(await rpc(base, 'tools/list'));
  assert.equal(catalog.result.tools.length, 7);
});

const siteInfoUri = 'hyrz://service/site-info';
async function siteInfo(base: string, headers: Record<string, string> = {}) {
  const response = await rpc(base, 'resources/read', { uri: siteInfoUri }, headers);
  const body = await payload(response);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.result?.contents?.length, 1, JSON.stringify(body));
  assert.equal(body.result.contents[0].uri, siteInfoUri);
  assert.equal(body.result.contents[0].mimeType, 'application/json');
  return JSON.parse(body.result.contents[0].text);
}

test('网站信息资源在新旧协议下提供当前MCP连接的网站地址', async t => {
  const base = await fixture(t, dependencies(), loadConfig({ HYRZ_MCP_TOKEN: secret }));
  for (const version of ['2026-07-28', '2025-11-25']) {
    const headers = { 'MCP-Protocol-Version': version };
    const catalog = await payload(await rpc(base, 'resources/list', {}, headers));
    assert(catalog.result.resources.some((entry: { uri: string; mimeType: string }) =>
      entry.uri === siteInfoUri && entry.mimeType === 'application/json'));
    assert.deepEqual(await siteInfo(base, headers), { websiteUrl: base });
  }
});

test('网站信息资源优先使用配置的公开网址', async t => {
  const base = await fixture(t, dependencies(), loadConfig({ HYRZ_MCP_TOKEN: secret,
    HYRZ_PUBLIC_URL: 'https://public.example/' }), true);
  for (const version of ['2026-07-28', '2025-11-25']) {
    assert.deepEqual(await siteInfo(base, { 'MCP-Protocol-Version': version,
      Host: 'preview.example', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'untrusted.example' }),
    { websiteUrl: 'https://public.example' });
  }
});

test('网站信息资源按每次连接隔离地址，不缓存首个域名或采信转发Host', async t => {
  const app = createApp(loadConfig({ HYRZ_MCP_TOKEN: secret }), dependencies());
  app.set('trust proxy', 1);
  const servers = [app.listen(0, '127.0.0.1'), app.listen(0, '127.0.0.1')];
  await Promise.all(servers.map(server => once(server, 'listening')));
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise<void>(resolve => {
      server.closeAllConnections(); server.close(() => resolve());
    })));
    await app.locals.closeHyrzMcp?.();
  });
  const bases = servers.map(server => {
    const address = server.address(); assert(address && typeof address !== 'string');
    return `http://127.0.0.1:${address.port}`;
  });
  const connections = [bases[0], bases[1], bases[1], bases[0]];
  for (const version of ['2026-07-28', '2025-11-25']) {
    const results = await Promise.all(connections.map(base => siteInfo(base, {
      'MCP-Protocol-Version': version, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'untrusted.example' })));
    assert.deepEqual(results, connections.map(base => ({ websiteUrl: base.replace('http:', 'https:') })));
  }
});

test('网站信息资源需要同一MCP的认证且不接受跨站读取', async t => {
  const base = await fixture(t);
  const attempts: Array<Record<string, string>> = [{ Authorization: '' }, { Authorization: 'Bearer wrong' },
    { Origin: 'https://untrusted.example' }];
  for (const headers of attempts) {
    const response = await rpc(base, 'resources/read', { uri: siteInfoUri }, headers);
    assert.equal(response.status, 'Origin' in headers ? 403 : 401);
  }
  const disabled = await fixture(t, dependencies(), loadConfig({}));
  assert.equal((await rpc(disabled, 'resources/read', { uri: siteInfoUri })).status, 503);
});

test('hyrz skill资源仍需后台认证并拒绝跨站读取', async t => {
  const base = await fixture(t);
  for (const [method, params] of [['resources/list', {}], ['resources/read', { uri: 'skill://hyrz-service/SKILL.md' }]] as const) {
    assert.equal((await rpc(base, method, params, { Authorization: '' })).status, 401);
    assert.equal((await rpc(base, method, params, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await rpc(base, method, params, { Origin: 'https://untrusted.example' })).status, 403);
  }
  const disabled = await fixture(t, dependencies(), loadConfig({}));
  assert.equal((await rpc(disabled, 'resources/read', { uri: 'skill://hyrz-service/SKILL.md' })).status, 503);
});

test('hyrz skill仅读取已挂载的固定资源，不暴露其他文件', async t => {
  const base = await fixture(t);
  for (const uri of ['skill://hyrz-service/../config.ts', 'file:///etc/passwd', 'skill://hyrz-service/agents/openai.yaml']) {
    const body = await payload(await rpc(base, 'resources/read', { uri }));
    assert.equal(typeof body.error?.code, 'number', 'unmounted resources must return a protocol error');
    assert.equal(body.result, undefined);
    assert.doesNotMatch(JSON.stringify(body), /name: hyrz-service|HYRZ_MCP_TOKEN=/);
  }
});

test('hyrz 未配置时关闭，网站健康接口仍可用', async t => {
  const base = await fixture(t, dependencies(), loadConfig({}));
  assert.equal((await rpc(base, 'tools/list')).status, 503);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('hyrz 拒绝缺失或错误后台密钥，网站Cookie不能替代后台认证', async t => {
  const base = await fixture(t);
  for (const Authorization of ['', 'Bearer wrong', 'Basic wrong']) {
    const response = await rpc(base, 'tools/list', {}, { Authorization, Cookie: 'naruto_session=fixture.cookie.signature' });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /Bearer/);
    assert.equal((await response.text()).includes(secret), false);
  }
});

test('客户端请求头中的短Token必须与服务端配置完全一致', async t => {
  const base = await fixture(t, dependencies(), loadConfig({ HYRZ_MCP_TOKEN: 'demo' }));
  for (const [value, expectedStatus] of [['demo', 200], ['Demo', 401], ['demo1', 401], ['dem', 401]]) {
    assert.equal((await rpc(base, 'tools/list', {}, { Authorization: `Bearer ${value}` })).status, expectedStatus);
  }
});

test('hyrz 拒绝非允许来源且通过真实Mastra列出全部七个工具', async t => {
  const base = await fixture(t);
  assert.equal((await rpc(base, 'tools/list', {}, { Origin: 'https://untrusted.example' })).status, 403);
  const response = await rpc(base, 'tools/list');
  const body = await payload(response);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ['bind_qq', 'cancel_application', 'get_qrcode_status', 'qq_to_userid', 'refresh_qrcode', 'request_qrcode', 'unbind_qq']);
  const bindingTool = body.result.tools.find((tool: { name: string }) => tool.name === 'bind_qq');
  assert(JSON.stringify(bindingTool.outputSchema).includes('userId'));
  assert(!JSON.stringify(bindingTool.outputSchema).includes('bindingUrl'));
  assert(bindingTool.inputSchema.required.includes('bindingCode'));
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('hyrz 为现有MCP客户端保留无会话初始化和工具调用', async t => {
  const base = await fixture(t);
  const response = await rpc(base, 'initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'fixture', version: '1.0.0' } }, { 'MCP-Protocol-Version': '2025-11-25' });
  const body = await payload(response);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.result.serverInfo.name, 'hyrz');
  const resolved = await call(base, 'qq_to_userid', { qq: '123456789' }, { 'MCP-Protocol-Version': '2025-11-25' });
  assert.equal(resolved.userId, userId, JSON.stringify(resolved));
});

test('hyrz QQ绑定直接返回用户ID，解析和解绑由专用工具执行', async t => {
  const base = await fixture(t);
  const binding = await call(base, 'bind_qq', { qq: '123456789', bindingCode });
  assert.deepEqual(binding, { qq: '123456789', userId });
  assert.deepEqual(await call(base, 'qq_to_userid', { qq: '123456789' }), { qq: '123456789', userId });
  assert.deepEqual(await call(base, 'unbind_qq', { userId }), { userId, status: 'unbound' });
});

test('直接绑定拒绝未认证调用及非法QQ，不向绑定服务提交', async t => {
  const deps = dependencies(); let submitted = 0;
  deps.mcpBindings!.bind = async qq => { submitted++; return { qq, userId }; };
  const base = await fixture(t, deps);
  for (const Authorization of ['', 'Bearer wrong']) {
    assert.equal((await rpc(base, 'tools/call', { name: 'bind_qq', arguments: { qq: '123456789' } }, { Authorization })).status, 401);
  }
  for (const args of [{ qq: '0123' }, { qq: '123\n' }, { qq: 123 }, { qq: '123', userId }]) {
    const result = await payload(await rpc(base, 'tools/call', { name: 'bind_qq', arguments: { bindingCode, ...args } }));
    assert.equal(result.result.isError, true);
  }
  assert.equal(submitted, 0);
});

test('直接绑定保留停用错误并隐藏未知底层异常', async t => {
  const deps = dependencies();
  let failSafely = true;
  deps.mcpBindings!.bind = async () => {
    if (failSafely) throw new ApiError(403, '网站账号不存在或已停用。', 'MCP_USER_INACTIVE');
    throw new Error('private-database-details');
  };
  const base = await fixture(t, deps);
  const inactive = await call(base, 'bind_qq', { qq: '123456789', bindingCode });
  assert.equal(inactive.status, 'error'); assert.equal(inactive.code, 'MCP_USER_INACTIVE');
  failSafely = false;
  const unknown = await call(base, 'bind_qq', { qq: '123456789', bindingCode });
  assert.equal(unknown.status, 'error'); assert.equal(unknown.code, 'HYRZ_TOOL_FAILED');
  assert(!JSON.stringify(unknown).includes('private-database-details'));
});

test('网站绑定码透传给MCP绑定服务，错误绑定码不会回退无代码注册', async t => {
  const deps = dependencies(); const submitted: unknown[][] = [];
  deps.mcpBindings!.bind = async (qq, code?: string) => {
    submitted.push([qq, code]);
    if (code) throw new ApiError(409, '绑定码已失效，请重新生成。', 'MCP_QQ_BINDING_CODE_EXPIRED');
    return { qq, userId };
  };
  const base = await fixture(t, deps);
  const failure = await call(base, 'bind_qq', { qq: '123456789', bindingCode });
  assert.equal(failure.status, 'error'); assert.equal(failure.code, 'MCP_QQ_BINDING_CODE_EXPIRED');
  assert.deepEqual(submitted, [['123456789', bindingCode]]);
  assert(!JSON.stringify(failure).includes(bindingCode));
  const missing = await payload(await rpc(base, 'tools/call', { name: 'bind_qq', arguments: { qq: '123456789' } }));
  assert.equal(missing.result.isError, true);
  assert.deepEqual(submitted, [['123456789', bindingCode]]);
});

test('MCP拒绝格式错误的绑定码且不调用绑定服务', async t => {
  const deps = dependencies(); let submitted = false;
  deps.mcpBindings!.bind = async qq => { submitted = true; return { qq, userId }; };
  const base = await fixture(t, deps);
  for (const code of [undefined, '', 'ABCD1234', null, 123, `${bindingCode}\n`]) {
    const response = await payload(await rpc(base, 'tools/call', {
      name: 'bind_qq', arguments: { qq: '123456789', bindingCode: code },
    }));
    assert.equal(response.result.isError, true, `bindingCode: ${JSON.stringify(code)}`);
  }
  assert.equal(submitted, false);
});

test('网站数字QQ发码查询和解绑需要登录且只使用Cookie身份，无需官方机器人配置', async t => {
  const deps = dependencies(); const calls: unknown[][] = [];
  deps.mcpBindings!.getStatus = async id => { calls.push(['status', id]); return { enabled: true, binding: null, challenge: null }; };
  deps.mcpBindings!.createChallenge = async id => {
    calls.push(['challenge', id]); return { id: taskId, code: bindingCode, expiresAt: '2099-11-06T00:05:00.000Z' };
  };
  deps.mcpBindings!.unbindRobot = async id => { calls.push(['unbind', id]); return { userId: id, status: 'unbound' }; };
  const base = await fixture(t, deps);
  const endpoint = `${base}/api/qq-number-binding`;
  const send = (method: string, suffix = '', value: unknown = {}) => fetch(`${endpoint}${suffix}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: 'naruto_session=fixture.cookie.signature' },
    ...(method === 'POST' ? { body: JSON.stringify(value) } : {}),
  });
  for (const [method, suffix] of [['GET', ''], ['POST', '/challenge'], ['DELETE', '']]) {
    assert.equal((await fetch(`${endpoint}${suffix}`, { method, headers: { 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}) })).status, 401);
  }
  assert.deepEqual(calls, []);
  assert.equal((await send('GET', `?userId=${otherUserId}`)).status, 200);
  const challenge = await send('POST', '/challenge'); assert.equal(challenge.status, 201);
  assert.deepEqual(await challenge.json(), { id: taskId, code: bindingCode, expiresAt: '2099-11-06T00:05:00.000Z' });
  assert.equal((await send('POST', '/challenge', { userId: otherUserId })).status, 400);
  assert.equal((await send('DELETE', `?userId=${otherUserId}`)).status, 204);
  assert.deepEqual(calls, [['status', userId], ['challenge', userId], ['unbind', userId]]);
});

test('网站数字QQ接口拒绝跨站写入，未配置MCP时不伪装可绑定', async t => {
  const deps = dependencies(); let submitted = false;
  deps.mcpBindings!.createChallenge = async () => { submitted = true; throw new Error('unexpected mutation'); };
  const base = await fixture(t, deps);
  const headers = { 'Content-Type': 'application/json', Cookie: 'naruto_session=fixture.cookie.signature' };
  for (const extra of [{ Origin: 'https://hostile.example' }, { 'Sec-Fetch-Site': 'cross-site' }] as Record<string, string>[]) {
    assert.equal((await fetch(`${base}/api/qq-number-binding/challenge`, {
      method: 'POST', headers: { ...headers, ...extra }, body: '{}',
    })).status, 403);
  }
  assert.equal(submitted, false);
  const disabled = await fixture(t, deps, loadConfig({}));
  const status = await fetch(`${disabled}/api/qq-number-binding`, { headers });
  assert.deepEqual(await status.json(), { enabled: false, binding: null, challenge: null });
  assert.equal((await fetch(`${disabled}/api/qq-number-binding/challenge`, { method: 'POST', headers, body: '{}' })).status, 503);
});

test('hyrz 申请保留幂等ID并报告已有任务的真实参数，不假称新参数生效', async t => {
  const deps = dependencies();
  const submitted: unknown[][] = [];
  deps.events.create = async (...args) => { submitted.push(args); return task as never; };
  const base = await fixture(t, deps);
  const result = await call(base, 'request_qrcode', { userId, requestId, loginType: 'android_wechat',
    userOptions: { equipmentStamina: true, secretRealmMode: 'all' } });
  assert.equal(result.taskId, taskId);
  assert.equal(result.loginType, 'ios_wechat');
  assert.deepEqual(result.userOptions, task.userOptions);
  assert.equal(submitted[0][0], userId);
  assert.equal(submitted[0][1], requestId);
  assert.equal(submitted[0][3], 'android_wechat');
});

test('工具只下发四档团本，拒绝指定难度、跨类型和额外扣券参数', async t => {
  const deps = dependencies();
  const submitted: unknown[] = [];
  deps.events.create = async (...args) => {
    submitted.push(args[2]);
    return { ...task, userOptions: args[2] } as never;
  };
  const base = await fixture(t, deps);
  const options = { equipmentStamina: true, secretRealmMode: 'all', mainTask: 'team_raid', teamRaidMode: 'ten_tails' };
  const args = { userId, requestId, loginType: 'android_qq' };
  const valid = [options, { ...options, teamRaidMode: 'limbo' },
    { ...options, teamRaidMode: 'shinobi_war', teamRaidRulesVersion: 2 },
    { ...options, teamRaidMode: 'tailed_beasts', teamRaidRulesVersion: 2 }];
  for (const userOptions of valid) {
    const result = await call(base, 'request_qrcode', { ...args, userOptions });
    assert.deepEqual(result.userOptions, userOptions);
  }
  for (const teamRaidMode of ['shinobi_war', 'tailed_beasts']) {
    const result = await call(base, 'request_qrcode', { ...args, userOptions: { ...options, teamRaidMode } });
    assert.equal(result.code, 'RAID_RULES_CHANGED');
  }
  for (const userOptions of [{ ...options, mainTask: 'daily' }, { ...options, teamRaidMode: 'shinobi_war', teamRaidDifficulty: 'normal' },
    { ...options, teamRaidMode: 'pain' }, { ...options, teamRaidMode: 'shinobi_war', paid: true }]) {
    const response = await payload(await rpc(base, 'tools/call', {
      name: 'request_qrcode', arguments: { ...args, userOptions },
    }));
    assert.ok(response.result, JSON.stringify(response));
  }
  assert.deepEqual(submitted, valid);
});

test('取消申请在新旧协议均先验证本人绑定，只取消指定的原任务', async t => {
  const deps = dependencies();
  const owner = 'abcdef00-abcd-4bcd-abcd-abcdef123456';
  const originalId = 'fedcba00-abcd-4bcd-abcd-fedcba123456';
  const calls: string[][] = [];
  deps.mcpBindings!.assertRobotBoundUser = async id => { calls.push(['bound', id]); };
  deps.events.cancel = async (id, user) => {
    calls.push(['cancel', id, user]);
    return { taskId: id, status: 'interrupted', privateField: 'must-not-leak' };
  };
  const base = await fixture(t, deps);
  for (const version of ['2026-07-28', '2025-11-25']) {
    assert.deepEqual(await call(base, 'cancel_application', { userId: owner.toUpperCase(), taskId: originalId.toUpperCase() },
      { 'MCP-Protocol-Version': version }), { taskId: originalId, status: 'interrupted' });
  }
  assert.deepEqual(calls, Array.from({ length: 2 }, () => [['bound', owner], ['cancel', originalId, owner]]).flat());
});

test('取消申请拒绝缺失或无效的ID、额外参数及停用账号', async t => {
  const deps = dependencies();
  let submitted = 0;
  deps.events.cancel = async id => { submitted++; return { taskId: id, status: 'interrupted' }; };
  const base = await fixture(t, deps);
  for (const args of [{ userId }, { userId: 'invalid', taskId }, { userId, taskId: 'invalid' },
    { userId, taskId, createdAt: task.createdAt }]) {
    const body = await payload(await rpc(base, 'tools/call', { name: 'cancel_application', arguments: args }));
    assert.equal(body.result.isError, true);
  }
  deps.mcpBindings!.assertRobotBoundUser = async () => { throw new ApiError(403, '账号已停用。', 'ACCOUNT_DISABLED'); };
  assert.equal((await call(base, 'cancel_application', { userId, taskId })).code, 'ACCOUNT_DISABLED');
  assert.equal(submitted, 0);
});

test('取消申请保留归属、期限和任务状态错误，服务异常时不误报成功', async t => {
  const deps = dependencies();
  const base = await fixture(t, deps);
  assert.equal((await call(base, 'cancel_application', { userId, taskId })).code, 'CANCEL_UNAVAILABLE');
  for (const [error, code] of [
    [new ApiError(404, '申请不存在。', 'TASK_RUN_NOT_FOUND'), 'TASK_RUN_NOT_FOUND'],
    [new ApiError(409, '申请已超过 10 分钟。', 'CANCEL_WINDOW_EXPIRED'), 'CANCEL_WINDOW_EXPIRED'],
    [new ApiError(409, '任务已结束。', 'TASK_NOT_RUNNING'), 'TASK_NOT_RUNNING'],
    [new Error('must-not-leak'), 'HYRZ_TOOL_FAILED'],
  ] as const) {
    deps.events.cancel = async () => { throw error; };
    const body = await payload(await rpc(base, 'tools/call', { name: 'cancel_application', arguments: { userId, taskId } }));
    assert.equal(body.result.isError, true);
    const output = body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
    assert.equal((output.result ?? output).code, code);
    assert(!JSON.stringify(body).includes('must-not-leak'));
  }
});

test('申请已取消时，重放申请、刷新和取码均提示已取消', async t => {
  const deps = dependencies();
  const cancelled = async () => ({ ...task, status: 'failed', runStatus: 'interrupted', errorCode: 'user_cancelled' } as const);
  deps.events.create = deps.events.refresh = deps.events.getForUser = cancelled;
  const base = await fixture(t, deps);
  for (const [name, args] of [['request_qrcode', { userId, requestId, loginType: 'ios_wechat' }],
    ['refresh_qrcode', { userId, taskId }], ['get_qrcode_status', { userId, taskId }]] as const) {
    assert.deepEqual(await call(base, name, args), { taskId, status: 'error', code: 'QR_REQUEST_CANCELLED', message: '本次申请已取消。' });
  }
});

test('刷新工具在新旧协议复用原任务并规范化ID，不创建新申请或暴露旧图片', async t => {
  const deps = dependencies();
  const owner = 'abcdef00-abcd-4bcd-abcd-abcdef123456';
  const originalId = 'fedcba00-abcd-4bcd-abcd-fedcba123456';
  const calls: string[][] = [];
  deps.mcpBindings!.assertRobotBoundUser = async id => { calls.push(['bound', id]); };
  deps.events.refresh = async (id, user) => {
    calls.push(['refresh', id, user]);
    return { ...task, id, status: 'preparing_qr', refreshRequestId: requestId,
      privateCredential: 'must-not-leak' } as never;
  };
  deps.events.create = async () => assert.fail('refresh must not create a new task');
  deps.storage.read = async () => assert.fail('refresh must not return the previous QR image');
  const base = await fixture(t, deps);
  for (const version of ['2026-07-28', '2025-11-25']) {
    assert.deepEqual(await call(base, 'refresh_qrcode', { userId: owner.toUpperCase(), taskId: originalId.toUpperCase() },
      { 'MCP-Protocol-Version': version }), { status: 'running', taskId: originalId, expiresAt: task.expiresAt });
  }
  assert.deepEqual(calls, Array.from({ length: 2 }, () => [['bound', owner], ['refresh', originalId, owner]]).flat());
});

test('刷新工具要求有效网站绑定，未绑定或停用时不提交刷新', async t => {
  const deps = dependencies();
  deps.events.refresh = async () => assert.fail('a rejected account must not refresh');
  let code = 'MCP_QQ_NOT_BOUND';
  deps.mcpBindings!.assertRobotBoundUser = async () => { throw new ApiError(403, '账号不可用。', code); };
  const base = await fixture(t, deps);
  for (code of ['MCP_QQ_NOT_BOUND', 'ACCOUNT_DISABLED']) {
    const result = await call(base, 'refresh_qrcode', { userId, taskId });
    assert.equal(result.status, 'error'); assert.equal(result.code, code);
  }
});

test('刷新工具拒绝非法ID和额外申请参数，认证及来源检查先于业务操作', async t => {
  const deps = dependencies();
  deps.events.refresh = async () => assert.fail('an invalid request must not refresh');
  const base = await fixture(t, deps);
  for (const args of [{ userId, taskId: `${taskId}\n` }, { userId: 'invalid', taskId },
    { userId, taskId, loginType: 'android_qq' }, { userId }]) {
    const body = await payload(await rpc(base, 'tools/call', { name: 'refresh_qrcode', arguments: args }));
    assert.equal(body.result.isError, true);
  }
  for (const [headers, status] of [[{ Authorization: '' }, 401], [{ Origin: 'https://untrusted.example' }, 403]] as const) {
    assert.equal((await rpc(base, 'tools/call', { name: 'refresh_qrcode', arguments: { userId, taskId } }, headers)).status, status);
  }
});

test('刷新工具保留任务归属和执行服务错误，未配置时明确拒绝且不泄漏内部错误', async t => {
  const deps = dependencies();
  let error: Error = new ApiError(404, '申请不存在。');
  deps.events.refresh = async () => { throw error; };
  const base = await fixture(t, deps);
  for (const [failure, code] of [
    [error, 'HTTP_404'], [new ApiError(410, '占用已结束。'), 'HTTP_410'],
    [new ApiError(409, '不支持刷新。', 'REFRESH_UNSUPPORTED'), 'REFRESH_UNSUPPORTED'],
    [new ApiError(409, '二维码准备中。', 'QR_NOT_READY'), 'QR_NOT_READY'],
    [new Error('private-credential=must-not-leak'), 'HYRZ_TOOL_FAILED'],
  ] as const) {
    error = failure;
    const body = await payload(await rpc(base, 'tools/call', { name: 'refresh_qrcode', arguments: { userId, taskId } }));
    assert.equal(body.result.isError, true);
    const output = body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
    assert.equal((output.result ?? output).code, code);
    assert(!JSON.stringify(body).includes('must-not-leak'));
  }
  const disabled = await fixture(t);
  const missing = await call(disabled, 'refresh_qrcode', { userId, taskId });
  assert.equal(missing.status, 'error'); assert.equal(missing.code, 'QR_REFRESH_UNAVAILABLE');
});

test('刷新工具不把已扫码、已授权或结束任务误报为刷新中', async t => {
  const deps = dependencies();
  let current = { ...task } as never;
  deps.events.refresh = async () => current;
  const base = await fixture(t, deps);
  for (const flags of [{ scanCaptured: true }, { loginAuthorized: true }, { runStatus: 'finishing_login' },
    { runStatus: 'running_daily' }, { runStatus: 'completed' }, { status: 'expired' },
    { status: 'failed' }, { runStatus: 'interrupted' }]) {
    current = { ...task, ...flags } as never;
    assert.equal((await call(base, 'refresh_qrcode', { userId, taskId })).status, 'error');
  }
});

test('刷新后单次获取等待新二维码，仍使用原任务且不签发刷新中的旧图', async t => {
  const deps = dependencies();
  let refreshing = false;
  let polls = 0;
  let imageReads = 0;
  deps.events.create = async () => assert.fail('refresh must not create a task');
  deps.events.refresh = async () => { refreshing = true; return { ...task, refreshRequestId: requestId } as never; };
  deps.events.getForUser = async (id, owner) => {
    assert.equal(id, taskId); assert.equal(owner, userId);
    assert(refreshing);
    return { ...task, status: 'qr_ready', qrRevision: requestId, ...(polls++ === 0 ? { refreshRequestId: requestId } : {}) } as never;
  };
  deps.storage.read = async () => { imageReads++; assert(polls >= 2); return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]); };
  deps.storage.signUrl = async () => 'https://fixture.example/new-qr.png';
  const base = await fixture(t, deps);
  assert.equal((await call(base, 'refresh_qrcode', { userId, taskId })).status, 'running');
  const ready = await call(base, 'get_qrcode_status', { userId, taskId });
  assert.equal(ready.status, 'success'); assert.equal(ready.taskId, taskId);
  assert.equal(ready.url, 'https://fixture.example/new-qr.png'); assert.equal(imageReads, 1);
});

test('hyrz 拒绝带换行的申请ID，不向任务服务提交', async t => {
  const deps = dependencies();
  let submitted = false;
  deps.events.create = async () => { submitted = true; return task as never; };
  const base = await fixture(t, deps);
  const body = await payload(await rpc(base, 'tools/call', { name: 'request_qrcode', arguments: {
    userId, requestId: `${requestId}\n`, loginType: 'android_wechat',
  } }));
  assert.equal(body.result.isError, true);
  assert.equal(submitted, false);
});

test('hyrz 用户ID工具每次核对有效账号，拒绝停用后继续调用且错误不泄漏底层内容', async t => {
  const deps = dependencies();
  deps.mcpBindings!.assertRobotBoundUser = async () => { throw new ApiError(403, '账号不可用。', 'ACCOUNT_DISABLED'); };
  const base = await fixture(t, deps);
  const result = await call(base, 'request_qrcode', { userId, requestId, loginType: 'android_qq' });
  assert.equal(result.status, 'error'); assert.equal(result.code, 'ACCOUNT_DISABLED');
  const deps2 = dependencies();
  deps2.mcpBindings!.resolveRobot = async () => { throw new Error('secret=should-never-appear'); };
  const base2 = await fixture(t, deps2);
  const unknown = await call(base2, 'qq_to_userid', { qq: '123456789' });
  assert.equal(unknown.status, 'error');
  assert(!JSON.stringify(unknown).includes('should-never-appear'));
});

test('hyrz 并发查询仍使用各自的用户ID和任务，不能读取他人二维码', async t => {
  const deps = dependencies();
  deps.storage.read = async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  deps.storage.signUrl = async id => `https://fixture.example/${id}.png`;
  deps.events.getForUser = async (id, owner) => {
    await new Promise(resolve => setImmediate(resolve));
    if (owner !== userId && owner !== otherUserId || id !== owner) throw new ApiError(404, '申请不存在。');
    return { ...task, id } as never;
  };
  const base = await fixture(t, deps);
  const results = await Promise.all([userId, otherUserId].map(id => call(base, 'get_qrcode_status', { userId: id, taskId: id })));
  assert.deepEqual(results.map(result => [result.taskId, result.status]), [[userId, 'success'], [otherUserId, 'success']]);
  assert.deepEqual(results.map(result => result.url), [`https://fixture.example/${userId}.png`, `https://fixture.example/${otherUserId}.png`]);
  const foreign = await call(base, 'get_qrcode_status', { userId, taskId });
  assert.equal(foreign.status, 'error');
});

test('hyrz 接受大写UUID但以同一规范用户和任务身份查询', async t => {
  const id = 'abcdef00-abcd-4bcd-abcd-abcdef123456';
  const deps = dependencies();
  deps.storage.read = async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  deps.storage.signUrl = async () => 'https://fixture.example/qr.png';
  deps.mcpBindings!.assertRobotBoundUser = async owner => { assert.equal(owner, id); };
  deps.events.getForUser = async (requested, owner) => { assert.equal(requested, id); assert.equal(owner, id); return { ...task, id } as never; };
  const base = await fixture(t, deps);
  assert.equal((await call(base, 'get_qrcode_status', { userId: id.toUpperCase(), taskId: id.toUpperCase() })).status, 'success');
});

test('hyrz 单次获取内部等到二维码就绪，不向调用方返回准备中', async t => {
  const deps = dependencies(); let reads = 0;
  deps.storage.read = async () => ++reads < 2 ? null : Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  deps.storage.signUrl = async () => 'https://fixture.example/ready.png';
  const base = await fixture(t, deps);
  const result = await call(base, 'get_qrcode_status', { userId, taskId });
  assert.equal(result.status, 'success');
  assert.equal(result.url, 'https://fixture.example/ready.png');
  assert.equal(reads, 2);
});

test('已受理的申请只取码一次即可度过存储抖动，不重复提交或刷新', async t => {
  const deps = dependencies();
  let creates = 0, refreshes = 0, checks = 0, reads = 0;
  deps.events.create = async () => { creates++; return task as never; };
  deps.events.refresh = async () => { refreshes++; return task as never; };
  deps.mcpBindings!.assertRobotBoundUser = async owner => { assert.equal(owner, userId); checks++; };
  deps.storage.read = async id => {
    assert.equal(id, taskId);
    if (++reads === 1) throw new ApiError(503, 'fixture-private');
    return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  };
  deps.storage.signUrl = async () => 'https://fixture.example/ready.png';
  const base = await fixture(t, deps);
  const accepted = await call(base, 'request_qrcode', { userId, requestId, loginType: 'ios_wechat' });
  assert.equal(accepted.status, 'running');
  const result = await call(base, 'get_qrcode_status', { userId, taskId: accepted.taskId });
  assert.equal(result.status, 'success');
  assert.equal(result.taskId, taskId);
  assert.equal(result.url, 'https://fixture.example/ready.png');
  assert.deepEqual({ creates, refreshes, checks, reads }, { creates: 1, refreshes: 0, checks: 3, reads: 2 });
});

test('hyrz 两分钟未出码返回MCP超时错误，工具声明不再包含running结果', async t => {
  const deps = dependencies();
  let observed!: () => void;
  const firstRead = new Promise<void>(resolve => { observed = resolve; });
  deps.storage.read = async () => { observed(); return null; };
  const base = await fixture(t, deps);
  const catalog = await payload(await rpc(base, 'tools/list'));
  const tool = catalog.result.tools.find((value: { name: string }) => value.name === 'get_qrcode_status');
  assert(!JSON.stringify(tool.outputSchema).includes('running'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = rpc(base, 'tools/call', { name: 'get_qrcode_status', arguments: { userId, taskId } });
  await firstRead;
  t.mock.timers.tick(120_000);
  const body = await payload(await response);
  assert.equal(body.result.isError, true);
  const output = body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
  assert.equal((output.result ?? output).code, 'QR_TIMEOUT');
});

test('数字QQ确认必须使用网站登录身份和明确确认，不依赖MCP传userId', async t => {
  const deps = dependencies();
  const confirmed: string[] = [];
  deps.mcpBindings!.confirm = async id => { confirmed.push(id); return { qq: '123456789', userId: id, boundAt: '2026-11-06T00:00:00.000Z' }; };
  const base = await fixture(t, deps);
  const send = (path: string, cookie = '', body: unknown = { token }) => fetch(`${base}/api/mcp-bindings/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
  assert.equal((await send('preview')).status, 401);
  assert.equal((await send('confirm')).status, 401);
  const cookie = 'naruto_session=fixture.cookie.signature';
  assert.equal((await send('preview', cookie)).status, 200);
  assert.deepEqual(confirmed, []);
  assert.equal((await send('confirm', cookie, { token, userId: otherUserId })).status, 400);
  assert.equal((await send('confirm', cookie)).status, 400);
  for (const expectedUserId of ['', null, 12, `${userId}\n`, 'not-a-uuid']) {
    assert.equal((await send('confirm', cookie, { token, expectedUserId })).status, 400);
  }
  assert.equal((await send('preview', cookie, { token, expectedUserId: userId })).status, 400);
  assert.equal((await send('confirm', cookie, { token, expectedUserId: userId })).status, 200);
  assert.deepEqual(confirmed, [userId]);
});

test('真实MCP拒绝未绑定及只有其他机器人绑定的账号申请、取码和取消，网站凭码绑定后才允许', async t => {
  const requireServer = createRequire(new URL('../src/server/package.json', import.meta.url));
  const { PGlite } = requireServer('@electric-sql/pglite') as typeof import('../src/server/node_modules/@electric-sql/pglite/dist/index.js');
  const db = new PGlite();
  await db.exec(`CREATE SCHEMA naruto_login; CREATE TABLE naruto_login.users(
    id uuid PRIMARY KEY, username text NOT NULL, username_key text NOT NULL UNIQUE, password text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), is_invalid boolean NOT NULL DEFAULT true,
    is_admin boolean NOT NULL DEFAULT false, admin_note text NOT NULL DEFAULT '');`);
  const pool: McpQqBindingPool = { async connect() { return { async query(sql, values) {
    const result = values ? await db.query<Record<string, unknown>>(sql, values) : (await db.exec(sql)).at(-1)!;
    return { rows: result.rows };
  }, release() {} }; }, async end() {} };
  const appConfig = loadConfig({ HYRZ_MCP_TOKEN: secret,
    DATABASE_URL: 'postgresql://fixture:fixture@database.invalid/fixture' });
  const store = new PgMcpQqBindingStore(appConfig, { beforeInitialize: async () => {}, pool });
  const robotStore = new PgQqRobotBindingStore(appConfig, { beforeInitialize: async () => {}, pool });
  const bindingService = new McpQqBindingService(appConfig, { beforeInitialize: async () => {}, store, robotStore });
  const deps = dependencies(); let created = 0;
  deps.events.create = async () => { created++; return task as never; };
  deps.events.cancel = async id => ({ taskId: id, status: 'interrupted' });
  deps.mcpBindings = bindingService;
  deps.storage.read = async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  deps.storage.signUrl = async () => 'https://fixture-bucket.oss-cn-shanghai.aliyuncs.com/login/qr.png?fixture=signed';
  const base = await fixture(t, deps, appConfig);
  t.after(async () => { await bindingService.close(); await db.close(); });
  await db.query(`INSERT INTO naruto_login.users(id, username, username_key, password, is_invalid)
    VALUES ($1, 'website-user', 'website-user', 'fixture-password', false)`, [userId]);
  assert.equal((await call(base, 'qq_to_userid', { qq: '123456789' })).code, 'MCP_QQ_NOT_BOUND');
  for (const legacyOnly of [false, true]) {
    if (legacyOnly) {
      await bindingService.confirm(userId, new URL((await bindingService.create('123456789', 'https://site.example')).bindingUrl).hash.slice('#mcp-bind='.length));
      await db.exec(`CREATE TABLE naruto_login.qq_bindings(user_id uuid PRIMARY KEY, member_openid text);
        INSERT INTO naruto_login.qq_bindings VALUES ('${userId}', 'other-bot-openid');`);
    }
    assert.equal((await call(base, 'request_qrcode', { userId, requestId, loginType: 'ios_wechat' })).code, 'MCP_QQ_NOT_BOUND');
    assert.equal((await call(base, 'get_qrcode_status', { userId, taskId })).code, 'MCP_QQ_NOT_BOUND');
    assert.equal((await call(base, 'cancel_application', { userId, taskId })).code, 'MCP_QQ_NOT_BOUND');
    assert.equal(created, 0, `other robot bound: ${legacyOnly}`);
  }
  const code = await bindingService.createChallenge(userId);
  const bound = await call(base, 'bind_qq', { qq: '123456789', bindingCode: code.code });
  assert.deepEqual(bound, { qq: '123456789', userId });
  assert.deepEqual(await call(base, 'bind_qq', { qq: '123456789', bindingCode: code.code }), bound);
  assert.equal((await db.query('SELECT * FROM naruto_login.users')).rows.length, 1);
  assert.equal((await db.query('SELECT * FROM naruto_login.qq_robot_bindings')).rows.length, 1);
  const owner = await call(base, 'qq_to_userid', { qq: '123456789' });
  assert.deepEqual(owner, bound);
  const requested = await call(base, 'request_qrcode', { userId: owner.userId, requestId, loginType: 'ios_wechat' });
  const ready = await call(base, 'get_qrcode_status', { userId: owner.userId, taskId: requested.taskId });
  assert.equal(created, 1);
  assert.equal(ready.status, 'success');
  assert.equal(ready.url, 'https://fixture-bucket.oss-cn-shanghai.aliyuncs.com/login/qr.png?fixture=signed');
  assert(Date.parse(ready.expiresAt) <= Date.now() + 60000);
  assert.deepEqual(await call(base, 'cancel_application', { userId: owner.userId, taskId: requested.taskId }),
    { taskId, status: 'interrupted' });
  await call(base, 'unbind_qq', { userId: owner.userId });
  assert.equal((await call(base, 'qq_to_userid', { qq: '123456789' })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal((await call(base, 'request_qrcode', { userId, requestId, loginType: 'ios_wechat' })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal((await call(base, 'get_qrcode_status', { userId, taskId })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal((await call(base, 'cancel_application', { userId, taskId })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal(created, 1);
});

test('登录网站发码后MCP立即绑定该账号，替换自动账号且网页无需二次确认', async t => {
  const requireServer = createRequire(new URL('../src/server/package.json', import.meta.url));
  const { PGlite } = requireServer('@electric-sql/pglite') as typeof import('../src/server/node_modules/@electric-sql/pglite/dist/index.js');
  const db = new PGlite();
  await db.exec(`CREATE SCHEMA naruto_login; CREATE TABLE naruto_login.users(
    id uuid PRIMARY KEY, username text NOT NULL, username_key text NOT NULL UNIQUE, password text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), is_invalid boolean NOT NULL DEFAULT true,
    is_admin boolean NOT NULL DEFAULT false, admin_note text NOT NULL DEFAULT '');`);
  await db.query(`INSERT INTO naruto_login.users(id,username,username_key,password,is_invalid)
    VALUES ($1,'website-user','website-user','fixture-password',false)`, [userId]);
  const pool: McpQqBindingPool = { async connect() { return { async query(sql, values) {
    const result = values ? await db.query<Record<string, unknown>>(sql, values) : (await db.exec(sql)).at(-1)!;
    return { rows: result.rows };
  }, release() {} }; }, async end() {} };
  const appConfig = loadConfig({ HYRZ_MCP_TOKEN: secret,
    DATABASE_URL: 'postgresql://fixture:fixture@database.invalid/fixture' });
  const store = new PgMcpQqBindingStore(appConfig, { beforeInitialize: async () => {}, pool });
  const robotStore = new PgQqRobotBindingStore(appConfig, { beforeInitialize: async () => {}, pool });
  const service = new McpQqBindingService(appConfig, { beforeInitialize: async () => {}, store, robotStore });
  const deps = dependencies(); deps.mcpBindings = service;
  let submissions = 0;
  deps.events.create = async () => { submissions++; return task as never; };
  const base = await fixture(t, deps, appConfig);
  t.after(async () => { await service.close(); await db.close(); });
  await service.getStatus(userId);
  await db.query(`INSERT INTO naruto_login.users(id, username, username_key, password, is_invalid, created_at)
    VALUES ($1, '0123456789abcdef01234567', '0123456789abcdef01234567', $2, false, $3)`, [otherUserId, 'A'.repeat(43), new Date('2026-11-06T00:00:00Z')]);
  await db.query('INSERT INTO naruto_login.qq_robot_bindings(user_id, qq_number, bound_at) VALUES ($1, $2, $3)',
    [otherUserId, '123456789', new Date('2026-11-06T00:00:00Z')]);
  assert.equal((await call(base, 'qq_to_userid', { qq: '123456789' })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal((await call(base, 'request_qrcode', { userId: otherUserId, requestId, loginType: 'ios_wechat' })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal((await call(base, 'get_qrcode_status', { userId: otherUserId, taskId })).code, 'MCP_QQ_NOT_BOUND');
  assert.equal(submissions, 0);
  const cookie = { Cookie: 'naruto_session=fixture.cookie.signature', 'Content-Type': 'application/json' };
  const response = await fetch(`${base}/api/qq-number-binding/challenge`, { method: 'POST', headers: cookie, body: '{}' });
  assert.equal(response.status, 201); const challenge = await response.json();
  assert.match(challenge.code, /^[A-Za-z0-9_-]{24}$/);
  const bound = await call(base, 'bind_qq', { qq: '123456789', bindingCode: challenge.code });
  assert.deepEqual(bound, { qq: '123456789', userId });
  const status = await (await fetch(`${base}/api/qq-number-binding`, { headers: cookie })).json();
  assert.equal(status.binding.qq, '123456789'); assert.equal(status.challenge, null);
  assert(!JSON.stringify(status).includes(challenge.code));
  assert.deepEqual(await call(base, 'bind_qq', { qq: '123456789', bindingCode: challenge.code }), bound);
  assert.equal((await call(base, 'bind_qq', { qq: '987654321', bindingCode: challenge.code })).status, 'error');
  assert.deepEqual(await call(base, 'qq_to_userid', { qq: '123456789' }), bound);
  assert.equal((await db.query('SELECT * FROM naruto_login.users')).rows.length, 2, '转绑保留旧账号且不额外注册');
  assert.equal((await fetch(`${base}/api/qq-number-binding`, { method: 'DELETE', headers: cookie })).status, 204);
  assert.equal((await call(base, 'bind_qq', { qq: '123456789', bindingCode: challenge.code })).status, 'error');
  assert.equal((await db.query('SELECT * FROM naruto_login.qq_robot_bindings')).rows.length, 0);
  assert.equal((await db.query('SELECT * FROM naruto_login.users')).rows.length, 2);
});

test('确认时 Cookie 已换账号必须拒绝写入，原账号仍可消费原令牌', async t => {
  const requireServer = createRequire(new URL('../src/server/package.json', import.meta.url));
  const { PGlite } = requireServer('@electric-sql/pglite') as typeof import('../src/server/node_modules/@electric-sql/pglite/dist/index.js');
  const db = new PGlite();
  await db.exec('CREATE SCHEMA naruto_login; CREATE TABLE naruto_login.users(id uuid PRIMARY KEY,is_invalid boolean NOT NULL DEFAULT false);');
  const displayedId = 'abcdef00-abcd-4bcd-abcd-abcdef123456';
  await db.query('INSERT INTO naruto_login.users(id) VALUES ($1), ($2)', [displayedId, otherUserId]);
  const pool: McpQqBindingPool = { async connect() { return { async query(sql, values) {
    const result = values ? await db.query<Record<string, unknown>>(sql, values) : (await db.exec(sql)).at(-1)!;
    return { rows: result.rows };
  }, release() {} }; }, async end() {} };
  const appConfig = loadConfig({ HYRZ_MCP_TOKEN: secret, HYRZ_PUBLIC_URL: 'https://site.example',
    DATABASE_URL: 'postgresql://fixture:fixture@database.invalid/fixture' });
  const store = new PgMcpQqBindingStore(appConfig, { beforeInitialize: async () => {}, pool });
  const service = new McpQqBindingService(appConfig, { beforeInitialize: async () => {}, store });
  const deps = dependencies(); deps.mcpBindings = service;
  deps.auth.getUser = async value => ({ id: value === 'other.cookie.signature' ? otherUserId : displayedId,
    username: '受控账号', isAdmin: false }) as never;
  const base = await fixture(t, deps, appConfig);
  t.after(async () => { await service.close(); await db.close(); });
  const pending = await service.create('123456789');
  const challenge = new URL(pending.bindingUrl).hash.slice('#mcp-bind='.length);
  const send = (action: string, cookie: string, body: unknown) => fetch(`${base}/api/mcp-bindings/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `naruto_session=${cookie}` }, body: JSON.stringify(body),
  });
  assert.equal((await send('preview', 'fixture.cookie.signature', { token: challenge })).status, 200);
  const rejected = await send('confirm', 'other.cookie.signature', { token: challenge, expectedUserId: displayedId });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'MCP_BINDING_ACCOUNT_CHANGED');
  assert.deepEqual((await db.query('SELECT * FROM naruto_login.qq_number_bindings')).rows, []);
  assert.deepEqual((await db.query('SELECT status, user_id FROM naruto_login.qq_number_binding_requests')).rows,
    [{ status: 'pending', user_id: null }]);
  assert.equal((await send('confirm', 'fixture.cookie.signature', {
    token: challenge, expectedUserId: displayedId.toUpperCase(),
  })).status, 200);
  assert.deepEqual(await service.resolve('123456789'), { qq: '123456789', userId: displayedId });
});
