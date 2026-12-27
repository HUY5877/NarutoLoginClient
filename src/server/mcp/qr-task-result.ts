import type { LoginEventService } from '../login-events.js';
import { ApiError } from '../errors.js';
import { logBackend } from '../logging.js';
import type { Task } from '../queue.js';
import type { ObjectReader } from '../storage.js';

export type QrTaskResult =
  | { status: 'running'; taskId: string; pollAfterMs: number }
  | { status: 'error'; taskId: string; code: string; message: string }
  | { status: 'success'; taskId: string; url: string; expiresAt: string };

type FinishedQrTaskResult = Exclude<QrTaskResult, { status: 'running' }>;

export function cancelledApplication(task: Task) {
  if (task.errorCode === 'user_cancelled') {
    return { status: 'error' as const, taskId: task.id, code: 'QR_REQUEST_CANCELLED', message: '本次申请已取消。' };
  }
}

const QR_WAIT_TIMEOUT_MS = 120_000;
const MAX_BACKOFF_MS = 8_000;
type Phase = 'binding' | 'initial' | 'image' | 'recheck' | 'record' | 'sign' | 'final';
type Probe = QrTaskResult | { status: 'retry'; phase: Phase; errorCode: string };

// Only retry known service interruptions. Never interpret a missing owner,
// an invalid snapshot, a revoked binding, or a signing error as "not ready".
function transientRead(error: unknown, phase: Phase): string | undefined {
  if (!(error instanceof ApiError) || error.status !== 503) return;
  if (phase === 'binding') return error.code === 'MCP_QQ_BINDING_UNAVAILABLE' ? error.code : undefined;
  if (phase === 'image') return 'QR_STORAGE_UNAVAILABLE';
  if (phase === 'sign') return;
  switch (error.code) {
    case 'LOGIN_EVENTS_UNAVAILABLE':
    case 'TASK_STATE_UNAVAILABLE':
    case 'REDIS_UNAVAILABLE':
      return error.code;
  }
}

interface Options {
  events: Pick<LoginEventService, 'getForUser' | 'recordStatus'>;
  storage: ObjectReader;
  now?: () => number;
}

export class QrTaskResultService {
  private readonly now: () => number;
  constructor(private readonly options: Options) { this.now = options.now ?? Date.now; }

  private running(taskId: string): QrTaskResult { return { status: 'running', taskId, pollAfterMs: 1000 }; }
  private error(taskId: string, code: string, message: string): Extract<QrTaskResult, { status: 'error' }> {
    return { status: 'error', taskId, code, message };
  }

  private queryFailed(taskId: string) {
    return this.error(taskId, 'QR_RESULT_UNAVAILABLE', '二维码查询暂时不可用，请稍后重试。');
  }

  async wait(userId: string, taskId: string, beforePoll?: () => Promise<void>): Promise<FinishedQrTaskResult> {
    const controller = new AbortController();
    let backoffMs = 0;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<FinishedQrTaskResult>(resolve => {
      deadlineTimer = setTimeout(() => {
        controller.abort();
        const result = backoffMs ? this.queryFailed(taskId)
          : this.error(taskId, 'QR_TIMEOUT', '二维码生成超时（2 分钟内未出码），请稍后重新申请。');
        logBackend('warn', 'hyrz.qr_wait_ended', {
          component: 'hyrz', errorCode: result.code, timeoutMs: QR_WAIT_TIMEOUT_MS,
        });
        resolve(result);
      }, QR_WAIT_TIMEOUT_MS);
    });
    const poll = async (): Promise<FinishedQrTaskResult> => {
      while (true) {
        controller.signal.throwIfAborted();
        const result = await this.probe(userId, taskId, controller.signal, beforePoll);
        controller.signal.throwIfAborted();
        if (result.status === 'retry') {
          // Restart the entire ownership/image check inside this same MCP call.
          // Never keep a partial image, a signed URL, or an old authorization.
          if (!backoffMs) logBackend('warn', 'hyrz.qr_read_interrupted', {
            component: 'hyrz', phase: result.phase, errorCode: result.errorCode,
          });
          backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs ? backoffMs * 2 : 1000);
        } else {
          if (backoffMs) logBackend('info', 'hyrz.qr_read_resumed', { component: 'hyrz', phase: result.status });
          backoffMs = 0;
          if (result.status !== 'running') return result;
        }
        const delay = result.status === 'retry' ? backoffMs : result.pollAfterMs;
        await new Promise<void>(resolve => { pollTimer = setTimeout(resolve, delay); });
      }
    };
    try {
      return await Promise.race([timeout, poll()]);
    } finally {
      controller.abort();
      clearTimeout(deadlineTimer);
      clearTimeout(pollTimer);
    }
  }

  private unavailable(task: Task, taskId: string): QrTaskResult | undefined {
    const cancelled = cancelledApplication(task);
    if (cancelled) return cancelled;
    if (task.status === 'failed' || task.runStatus === 'failed' || task.runStatus === 'interrupted') {
      return this.error(taskId, 'QR_FAILED', '本次二维码生成失败或任务已中断，请重新申请。');
    }
    const remaining = Date.parse(task.expiresAt) - this.now();
    if (task.status === 'expired' || task.runStatus === 'expired' || !Number.isFinite(remaining) || remaining < 1000) {
      return this.error(taskId, 'QR_EXPIRED', '二维码已过期，请重新申请。');
    }
    if (task.loginAuthorized || task.scanCaptured || task.runStatus === 'finishing_login'
      || task.runStatus === 'running_daily' || task.runStatus === 'completed') {
      return this.error(taskId, 'QR_UNAVAILABLE', '扫码已完成，无需再次扫码。');
    }
    if (task.refreshRequestId) return this.running(taskId);
  }

  async get(userId: string, taskId: string, signal?: AbortSignal): Promise<QrTaskResult> {
    const result = await this.probe(userId, taskId, signal);
    return result.status === 'retry' ? this.queryFailed(taskId) : result;
  }

  private async probe(userId: string, taskId: string, signal?: AbortSignal, beforePoll?: () => Promise<void>): Promise<Probe> {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (typeof userId !== 'string' || typeof taskId !== 'string' || !uuid.test(userId) || !uuid.test(taskId)) {
      throw new ApiError(400, '无效的用户或登录申请编号。');
    }
    let phase: Phase = 'binding';
    try {
      signal?.throwIfAborted();
      if (beforePoll) await beforePoll();
      signal?.throwIfAborted();
      phase = 'initial';
      const original = await this.options.events.getForUser(taskId, userId, { requireLive: true });
      signal?.throwIfAborted();
      const stopped = this.unavailable(original, taskId);
      if (stopped) return stopped;
      // Match the web image route: the object must contain a PNG header, not merely exist.
      phase = 'image';
      const content = await this.options.storage.read(taskId);
      signal?.throwIfAborted();
      phase = 'recheck';
      const current = await this.options.events.getForUser(taskId, userId, { requireLive: true });
      signal?.throwIfAborted();
      const changed = this.unavailable(current, taskId);
      if (changed) return changed;
      if (current.qrRevision !== original.qrRevision) return this.running(taskId);
      if (!content) {
        phase = 'record';
        if (current.status === 'qr_ready') await this.options.events.recordStatus(taskId, userId, 'preparing_qr');
        signal?.throwIfAborted();
        return this.running(taskId);
      }
      if (!content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        return this.error(taskId, 'QR_INVALID_IMAGE', '二维码图片格式无效，请重新申请。');
      }
      if (!this.options.storage.signUrl) {
        return this.error(taskId, 'QR_STORAGE_UNSUPPORTED', '当前使用本地图片存储，无法提供 OSS 签名链接。');
      }
      const issuedAt = this.now();
      const expiresSeconds = Math.min(60, Math.floor((Date.parse(current.expiresAt) - issuedAt) / 1000));
      if (expiresSeconds <= 0) return this.error(taskId, 'QR_EXPIRED', '二维码已过期，请重新申请。');
      // ali-oss signs at whole-second resolution. Report a conservative deadline.
      const expiresAt = Math.floor(issuedAt / 1000) * 1000 + expiresSeconds * 1000;
      phase = 'sign';
      const url = await this.options.storage.signUrl(taskId, expiresSeconds);
      signal?.throwIfAborted();
      phase = 'final';
      const latest = await this.options.events.getForUser(taskId, userId, { requireLive: true });
      signal?.throwIfAborted();
      const ended = this.unavailable(latest, taskId);
      if (ended) return ended;
      if (latest.qrRevision !== original.qrRevision || expiresAt > Date.parse(latest.expiresAt)) return this.running(taskId);
      if (expiresAt <= this.now()) return this.error(taskId, 'QR_EXPIRED', '二维码链接已过期，请重新查询。');
      phase = 'sign';
      if (new URL(url).protocol !== 'https:') throw new Error('Invalid storage URL');
      return { status: 'success', taskId, url, expiresAt: new Date(expiresAt).toISOString() };
    } catch (error) {
      if (signal?.aborted) throw error;
      const errorCode = transientRead(error, phase);
      if (errorCode) return { status: 'retry', phase, errorCode };
      if (phase === 'binding') throw error;
      // Dependency exception text may contain credentials or a signed URL.
      if (error instanceof ApiError && error.status === 404) {
        throw new ApiError(404, '登录申请不存在或不属于当前账号。');
      }
      logBackend('warn', 'hyrz.qr_read_failed', { component: 'hyrz', phase, errorCode: 'QR_RESULT_UNAVAILABLE' });
      return this.queryFailed(taskId);
    }
  }
}
