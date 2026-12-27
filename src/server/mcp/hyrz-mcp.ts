import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { noopLogger } from '@mastra/core/logger';
import { createTool } from '@mastra/core/tools';
import { MCPServer } from '@mastra/mcp';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Dependencies } from '../app.js';
import { ApiError } from '../errors.js';
import { cancelledApplication, QrTaskResultService } from './qr-task-result.js';
import { createHyrzSkillResources, HYRZ_SKILL_URI } from './skills.js';
import { logBackend } from '../logging.js';
import { loginTypes } from '../../shared/login-types.js';
import { mainTasks, secretRealmModes, teamRaidModes } from '../../shared/user-options.js';
import { parseApplicationOptions } from '../login-events.js';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const qq = z.string().regex(/^[1-9][0-9]*$/).describe('用户的真实数字 QQ 号，以字符串传入。');
const userOptions = z.object({ mainTask: z.enum(mainTasks).optional(), equipmentStamina: z.boolean().optional(),
  secretRealmMode: z.enum(secretRealmModes).optional(), teamRaidMode: z.enum(teamRaidModes).optional(),
  teamRaidRulesVersion: z.literal(2).optional().describe('仅忍界大战和尾兽战场必填 2，修罗正式挑战首次开启消耗 1 张挑战券。') }).strict();
const failure = z.object({ status: z.literal('error'), code: z.string(), message: z.string(), taskId: z.string().optional() });
const digest = (value: string) => createHash('sha256').update(value).digest();
type McpDependencies = Pick<Dependencies, 'events' | 'storage' | 'mcpBindings' | 'qqCaptures'> & { now?: () => number };

function safeFailure(error: unknown) {
  if (error instanceof ApiError) return { status: 'error' as const, code: error.code ?? `HTTP_${error.status}`, message: error.message };
  logBackend('error', 'hyrz.tool_failed', { component: 'hyrz', errorCode: 'HYRZ_TOOL_FAILED' });
  return { status: 'error' as const, code: 'HYRZ_TOOL_FAILED', message: '操作暂时未完成，请稍后重试。' };
}

async function safely<T>(run: () => Promise<T>) {
  try { return await run(); } catch (error) { return safeFailure(error); }
}

/** The bearer credential belongs only to a trusted bot backend, which may select a userId. */
export function createHyrzMcpHandler(config: Config, dependencies: McpDependencies) {
  const expected = config.hyrzMcpToken ? digest(config.hyrzMcpToken) : undefined;
  let server: MCPServer | undefined;
  const bindings = () => {
    if (!dependencies.mcpBindings) throw new ApiError(503, 'QQ 号绑定服务尚未配置。', 'HYRZ_BINDINGS_UNAVAILABLE');
    return dependencies.mcpBindings;
  };
  const qr = new QrTaskResultService({ events: dependencies.events, storage: dependencies.storage, now: dependencies.now });

  function mcpServer() {
    if (server) return server;
    const tools = {
      bind_qq: createTool({
        id: 'bind_qq', description: '使用真实消息发送者的数字 QQ 号绑定。必须提供网站登录后生成的 bindingCode，直接关联该网站账号，无需网页二次确认；未提供或代码错误均拒绝，不创建账号。返回 qq 和 userId；停用账号不会自动恢复。',
        inputSchema: z.object({ qq, bindingCode: z.string().length(24).regex(/^[A-Za-z0-9_-]{24}$/) }).strict(),
        outputSchema: z.object({ qq: z.string(), userId: uuid }).or(failure),
        execute: async input => safely(() => bindings().bind(input.qq, input.bindingCode)),
      }),
      unbind_qq: createTool({
        id: 'unbind_qq', description: '解除指定网站用户的新 QQ 机器人数字绑定。旧数字绑定和官方机器人 OpenID 群提醒绑定保持不变。',
        inputSchema: z.object({ userId: uuid }).strict(),
        outputSchema: z.object({ userId: z.string(), status: z.literal('unbound') }).or(failure),
        execute: async input => safely(async () => {
          const userId = input.userId.toLowerCase();
          return bindings().unbindRobot(userId);
        }),
      }),
      qq_to_userid: createTool({
        id: 'qq_to_userid', description: '查询数字 QQ 号已绑定的有效网站用户 userId，不创建用户。后续二维码和取消申请工具使用这个 userId。未绑定时停止操作，提示先登录网站生成绑定码，并用当前 QQ 向本机器人发送绑定命令。',
        inputSchema: z.object({ qq }).strict(),
        outputSchema: z.object({ qq: z.string(), userId: z.string() }).or(failure),
        execute: async input => safely(() => bindings().resolveRobot(input.qq)),
      }),
      request_qrcode: createTool({
        id: 'request_qrcode', description: '以 userId 提交游戏登录二维码申请，然后只调用一次 get_qrcode_status 获取结果，由获取工具内部等待最多2分钟。提供登录渠道和任务选项；同一次申请重试必须保留同一 UUID requestId，新的申请才换 ID。已有活动任务会返回其实际渠道和选项。省略选项时采用网页默认设置。',
        inputSchema: z.object({ userId: uuid, requestId: uuid, loginType: z.enum(loginTypes), userOptions: userOptions.optional() }).strict(),
        outputSchema: z.object({ status: z.literal('running'), taskId: z.string(), loginType: z.enum(loginTypes),
          userOptions, expiresAt: z.string() }).or(failure),
        execute: async input => safely(async () => {
          const userId = input.userId.toLowerCase();
          await bindings().assertRobotBoundUser(userId);
          const options = parseApplicationOptions(input.userOptions);
          if (input.loginType === 'android_qq' || input.loginType === 'ios_qq') await dependencies.qqCaptures?.initialize?.();
          const task = await dependencies.events.create(userId, input.requestId.toLowerCase(), options, input.loginType);
          const cancelled = cancelledApplication(task);
          if (cancelled) return cancelled;
          if (task.status === 'failed' || task.status === 'expired' || task.runStatus && ['failed', 'interrupted', 'expired', 'completed'].includes(task.runStatus)) {
            return { status: 'error' as const, taskId: task.id, code: 'QR_REQUEST_ENDED', message: '这次申请已结束。重新申请时请使用新的 requestId。' };
          }
          return { status: 'running' as const, taskId: task.id, loginType: task.loginType ?? input.loginType,
            userOptions: task.userOptions ?? options, expiresAt: task.expiresAt };
        }),
      }),
      cancel_application: createTool({
        id: 'cancel_application', description: '仅在本人明确要求取消时，使用已核验的 userId 和原 taskId 取消日常任务或决斗场周胜。仅限提交申请后 10 分钟内尚未结束的任务。返回 interrupted 表示申请已取消，模拟器由执行端异步关闭。取消后停止取码，不自动重新申请。',
        inputSchema: z.object({ userId: uuid, taskId: uuid }).strict(),
        outputSchema: z.object({ status: z.literal('interrupted'), taskId: uuid }).or(failure),
        execute: async input => safely(async () => {
          const userId = input.userId.toLowerCase();
          await bindings().assertRobotBoundUser(userId);
          if (!dependencies.events.cancel) throw new ApiError(503, '取消申请服务尚未配置。', 'CANCEL_UNAVAILABLE');
          const { taskId, status } = await dependencies.events.cancel(input.taskId.toLowerCase(), userId);
          return { taskId, status };
        }),
      }),
      refresh_qrcode: createTool({
        id: 'refresh_qrcode', description: '刷新该网站用户原任务的游戏登录二维码，不创建新任务，不改变登录渠道或任务选项。返回 running 只表示已提交刷新，随后调用一次 get_qrcode_status 等待新图片。已扫码、已授权或任务结束时不再刷新；执行服务器不支持刷新时返回错误。',
        inputSchema: z.object({ userId: uuid, taskId: uuid }).strict(),
        outputSchema: z.object({ status: z.literal('running'), taskId: z.string(), expiresAt: z.string() }).or(failure),
        execute: async input => safely(async () => {
          const userId = input.userId.toLowerCase();
          await bindings().assertRobotBoundUser(userId);
          if (!dependencies.events.refresh) throw new ApiError(503, '二维码刷新服务尚未配置。', 'QR_REFRESH_UNAVAILABLE');
          const task = await dependencies.events.refresh(input.taskId.toLowerCase(), userId);
          const cancelled = cancelledApplication(task);
          if (cancelled) return cancelled;
          if (task.loginAuthorized || task.scanCaptured || task.runStatus && ['finishing_login', 'running_daily', 'completed'].includes(task.runStatus)) {
            throw new ApiError(409, '扫码已完成，无需刷新二维码。', 'QR_UNAVAILABLE');
          }
          if (task.status === 'failed' || task.status === 'expired' || task.runStatus && ['failed', 'interrupted', 'expired'].includes(task.runStatus)) {
            throw new ApiError(410, '这次申请已结束，请重新申请二维码。', 'QR_REQUEST_ENDED');
          }
          return { status: 'running' as const, taskId: task.id, expiresAt: task.expiresAt };
        }),
      }),
      get_qrcode_status: createTool({
        id: 'get_qrcode_status', description: '获取该网站用户自己的二维码。每次申请只需调用一次；工具内部最多等待2分钟，短暂的读取故障由本次调用处理。就绪返回 success 与短期阿里云 OSS URL。持续无法查询返回 QR_RESULT_UNAVAILABLE，2分钟未出码返回 QR_TIMEOUT，失败、过期或已扫码立即返回 error。不返回准备中状态，不需要调用方轮询。success 只代表二维码就绪。',
        inputSchema: z.object({ userId: uuid, taskId: uuid }).strict(),
        outputSchema: z.object({ status: z.literal('success'), taskId: z.string(), url: z.string(), expiresAt: z.string() }).or(failure),
        execute: async input => safely(async () => {
          const userId = input.userId.toLowerCase();
          return qr.wait(userId, input.taskId.toLowerCase(), () => bindings().assertRobotBoundUser(userId));
        }),
      }),
    };
    server = new MCPServer({ id: 'hyrz', name: 'hyrz', version: '1.0.0', legacy: 'stateless', tools,
      description: '忍者日常 QQ 号绑定、游戏扫码与取消申请。',
      resources: createHyrzSkillResources(config.hyrzPublicUrl),
      instructions: `使用本服务前，先列出 hyrz 的 MCP 资源，读取 ${HYRZ_SKILL_URI}，并遵循其中的业务流程和身份授权要求。`,
      toolResult: { modelOutput: false, transform: ({ output, result }) => {
        if (output && typeof output === 'object' && 'status' in output && output.status === 'error') return { ...result, isError: true };
        return result;
      } },
    });
    // The site's fixed diagnostics replace SDK logging, which may otherwise include tool arguments/results.
    server.__setLogger(noopLogger);
    return server;
  }

  function reject(res: Response, status: number, message: string) {
    if (status === 401) res.set('WWW-Authenticate', 'Bearer realm="hyrz"');
    res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: status === 401 ? -32001 : -32000, message } });
  }

  return {
    async handle(req: Request, res: Response): Promise<void> {
      if (!expected) return reject(res, 503, 'hyrz MCP 尚未配置。');
      const header = req.get('Authorization') ?? '';
      const match = /^Bearer ([^\s]+)$/i.exec(header);
      if (!match || !timingSafeEqual(expected, digest(match[1]))) return reject(res, 401, '请提供有效的后台调用密钥。');
      const ownOrigin = `${req.protocol}://${req.get('Host')}`;
      const allowed = new Set([ownOrigin, ...config.allowedOrigins, ...(config.hyrzPublicUrl ? [new URL(config.hyrzPublicUrl).origin] : [])]);
      const origin = req.get('Origin');
      if (origin && !allowed.has(origin) || !origin && req.get('Sec-Fetch-Site') === 'cross-site') return reject(res, 403, '请求来源不被允许。');
      if (!dependencies.mcpBindings) return reject(res, 503, 'QQ 号绑定服务尚未配置。');
      // Keep the backend credential out of the SDK request context and diagnostics.
      (req as Request & { auth: { token: string; clientId: string; scopes: string[]; extra: { publicOrigin: string } } }).auth = {
        token: 'hyrz-trusted-backend', clientId: 'hyrz', scopes: ['hyrz:tools'], extra: { publicOrigin: ownOrigin },
      };
      await mcpServer().startHTTP({ url: new URL(req.originalUrl, 'http://localhost'), httpPath: '/api/mcp', req, res });
    },
    async close(): Promise<void> { await server?.close(); },
  };
}
