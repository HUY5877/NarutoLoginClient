import { useCallback, useEffect, useRef, useState } from 'react';
import { loginFailure } from '../../shared/task-errors';
import { CANCELLATION_WINDOW_MS } from '../../shared/cancellation';
import { DEFAULT_USER_OPTIONS, isLegacyRaid, mainTasks, parseUserOptions, secretRealmModes, withMainTask,
  type MainTask, type SecretRealmMode, type TeamRaidMode, type UserOptions } from '../../shared/user-options';
import { DEFAULT_LOGIN_TYPE, parseLoginType, type LoginType } from '../../shared/login-types';
import { expireLoginSession } from '../lib/login-expiry';
import { isRunTerminal, type RunStatus, type RunTask, type TaskRun } from '../lib/task-run';

export type SessionStatus = 'queued' | 'starting_emulator' | 'opening_game' | 'preparing_qr' | 'qr_ready' | 'failed' | 'expired';
export type Phase = 'idle' | 'restoring' | 'submitting' | 'query_failed' | 'login_confirmed' | SessionStatus;
export interface Session {
  id: string;
  status: SessionStatus;
  createdAt: string;
  expiresAt: string;
  simulation: boolean;
  error?: string;
  errorCode?: string;
  pollAfterMs?: number;
  showGetButton?: boolean;
  userOptions?: UserOptions;
  loginType?: LoginType;
  loginStartedAt?: string;
  loginAuthorized?: boolean;
  scanCaptured?: boolean;
  refreshSupported?: boolean;
  refreshRequestId?: string;
  qrRevision?: string;
  runStatus?: RunStatus;
}
interface ActiveResponse { session: Session | null; showGetButton: boolean }
interface PendingIntent { requestId: string; createdAt: number; expiresAt: number; userOptions: UserOptions; loginType: LoginType }
const intentLifetimeMs = 300_000;
const pendingKey = (userId: string) => `naruto-login:pending:${userId}`;
const statusLabels: Record<Phase, string> = {
  idle: '等待生成二维码', restoring: '正在查询本账户的登录申请', submitting: '正在提交已保存的登录申请',
  query_failed: '登录申请状态暂时无法确认', queued: '申请已收到，正在排队',
  starting_emulator: '正在准备独立游戏环境', opening_game: '正在打开火影忍者',
  preparing_qr: '正在准备登录二维码', qr_ready: '登录二维码已就绪', login_confirmed: '扫码授权已完成',
  failed: '这次准备未能完成', expired: '二维码已过期',
};
class RequestError extends Error {
  constructor(message: string, readonly status = 0, readonly code?: string) { super(message); }
}
function readPending(userId: string): PendingIntent | null {
  try {
    const value = JSON.parse(localStorage.getItem(pendingKey(userId)) || 'null') as PendingIntent | null;
    if (!value || typeof value.requestId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.requestId) ||
      !Number.isFinite(value.createdAt) || !Number.isFinite(value.expiresAt) ||
      value.createdAt > Date.now() || value.expiresAt <= Date.now()) return null;
    const expiresAt = Math.min(value.expiresAt, value.createdAt + intentLifetimeMs);
    const userOptions = parseUserOptions(value.userOptions);
    if (userOptions && isLegacyRaid(userOptions)) return null;
    const loginType = parseLoginType(value.loginType);
    return expiresAt > Date.now() && userOptions && loginType ? { ...value, expiresAt, userOptions, loginType } : null;
  } catch { return null; }
}
function clearPending(userId: string, requestId?: string) {
  try {
    if (!requestId || readPending(userId)?.requestId === requestId) localStorage.removeItem(pendingKey(userId));
  } catch { /* The server remains authoritative when storage is unavailable. */ }
}
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
async function request(path: string, signal: AbortSignal, init?: RequestInit) {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(path, {
      ...init, credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string; code?: string } | null;
      throw new RequestError(response.status === 401 ? '请先登录账户，再查询二维码。'
        : body?.error || '暂时无法查询登录申请，请稍后重试。', response.status, body?.code);
    }
    const body = await response.arrayBuffer();
    return new Response(body, { status: response.status, headers: response.headers });
  } catch (caught) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (caught instanceof RequestError) throw caught;
    throw new RequestError('网络暂时中断，申请状态尚未确认，请重试查询。');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
}
const retryable = (caught: unknown) => caught instanceof RequestError &&
  (caught.status === 0 || caught.status === 429 || caught.status >= 500);
async function retryRead(path: string, signal: AbortSignal, onRetry: () => void) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await request(path, signal); }
    catch (caught) {
      if (!retryable(caught) || attempt >= 2 || signal.aborted) throw caught;
      onRetry();
      await delay(1_000 * (attempt + 1), signal);
    }
  }
}
function validSession(value: Session): boolean {
  return typeof value?.id === 'string' && value.id.length > 0 &&
    ['queued', 'starting_emulator', 'opening_game', 'preparing_qr', 'qr_ready', 'failed', 'expired'].includes(value.status) &&
    Number.isFinite(Date.parse(value.expiresAt)) && parseUserOptions(value.userOptions) !== null && parseLoginType(value.loginType) !== null;
}
function isLive(value: Session | null): boolean {
  if (value?.runStatus && ['finishing_login', 'running_daily'].includes(value.runStatus)) return true;
  return Boolean(value && !['failed', 'expired'].includes(value.status) && Date.parse(value.expiresAt) > Date.now());
}

export function useLoginSession(userId: string | null, onUnauthorized: () => void) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [session, setSession] = useState<Session | null>(null);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [showGetButton, setShowGetButton] = useState(false);
  const [pendingUntil, setPendingUntil] = useState<number | null>(null);
  const [userOptions, setUserOptions] = useState<UserOptions>({ ...DEFAULT_USER_OPTIONS });
  const guestMainTask = useRef<MainTask>('daily');
  const lastRaidMode = useRef<TeamRaidMode | undefined>(undefined);
  const [loginType, setLoginType] = useState<LoginType>(DEFAULT_LOGIN_TYPE);
  const [acceptedRevision, setAcceptedRevision] = useState(0);
  const [confirmedTaskId, setConfirmedTaskId] = useState<string | null>(null);
  const confirmedTaskRef = useRef<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const qrUrlRef = useRef<string | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const runningRef = useRef(false);
  const canCreateRef = useRef(false);
  const expiryCheckedRef = useRef<number | null>(null);
  const restoredRef = useRef(false);
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  const replaceQr = useCallback((next: string | null) => {
    if (qrUrlRef.current) URL.revokeObjectURL(qrUrlRef.current);
    qrUrlRef.current = next;
    setQrUrl(next);
  }, []);
  const updateAvailability = useCallback((available: boolean) => {
    canCreateRef.current = available;
    setShowGetButton(available);
  }, []);

  const run = useCallback(async (mode: 'recover' | 'query' | 'refresh' | 'resume', restoredTask?: RunTask) => {
    if (!userId || runningRef.current) return;
    const requestedTaskId = mode === 'refresh' ? sessionRef.current?.id : null;
    runningRef.current = true;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = ++generationRef.current;
    const active = () => generationRef.current === generation && !controller.signal.aborted;
    const onRetry = () => { if (active()) setRetrying(true); };
    setOwnerId(userId);
    updateAvailability(false);
    setPhase('restoring');
    setError('');
    setRetrying(false);
    confirmedTaskRef.current = null;
    setConfirmedTaskId(null);
    replaceQr(null);
    const savedIntent = readPending(userId);
    setPendingUntil(savedIntent?.expiresAt ?? null);
    if (savedIntent) { setUserOptions(savedIntent.userOptions); setLoginType(savedIntent.loginType); }

    const readActive = async (): Promise<ActiveResponse> => {
      const response = await retryRead('/api/login-sessions/active', controller.signal, onRetry);
      const body = await response.json() as ActiveResponse;
      if (typeof body.showGetButton !== 'boolean' || (body.session !== null && !validSession(body.session))) {
        throw new RequestError('登录申请状态返回异常，请重试查询。');
      }
      return body;
    };
    const showInactive = (result: ActiveResponse) => {
      const outstanding = readPending(userId);
      setPendingUntil(outstanding?.expiresAt ?? null);
      if (!result.showGetButton || outstanding) {
        throw new RequestError(outstanding ? '已保存的申请仍在确认中，请稍后重试查询。' : '申请尚未结束，请稍后重试查询。');
      }
      let previous = sessionRef.current;
      if (previous && previous.status !== 'failed' && Date.parse(previous.expiresAt) <= Date.now()) {
        previous = expireLoginSession(previous);
        sessionRef.current = previous;
        setSession(previous);
      }
      setPhase(previous?.status === 'failed' ? 'failed'
        : previous && (previous.status === 'expired' || Date.parse(previous.expiresAt) <= Date.now()) ? 'expired' : 'idle');
      setError(previous?.status === 'failed' || previous?.errorCode === 'queue_timeout' ? loginFailure(previous.errorCode).error : '');
      setRetrying(false);
      updateAvailability(true);
    };
    const accept = (value: Session) => {
      if (value.status === 'expired') value = expireLoginSession(value, sessionRef.current);
      setAcceptedRevision(generation);
      sessionRef.current = value;
      setSession(value);
      setUserOptions(parseUserOptions(value.userOptions) ?? { ...DEFAULT_USER_OPTIONS });
      setLoginType(parseLoginType(value.loginType) ?? DEFAULT_LOGIN_TYPE);
      setNow(Date.now());
      clearPending(userId);
      setPendingUntil(null);
      updateAvailability(false);
      return value;
    };

    try {
      let result: ActiveResponse;
      if (mode === 'resume' && restoredTask) {
        const response = await retryRead(`/api/login-sessions/${encodeURIComponent(restoredTask.id)}`, controller.signal, onRetry);
        const existing = await response.json() as Session;
        if (!validSession(existing) || existing.id !== restoredTask.id) throw new RequestError('任务状态返回异常，请重试查询。');
        result = { session: existing, showGetButton: false };
      } else result = await readActive();
      if (!active()) return;
      let current = result.session;
      if (current) current = accept(current);
      if (!current && mode === 'recover' && savedIntent && savedIntent.expiresAt > Date.now()) {
        setPhase('submitting');
        for (let attempt = 0; ; attempt += 1) {
          try {
            const response = await request('/api/login-sessions', controller.signal, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ requestId: savedIntent.requestId, userOptions: savedIntent.userOptions, loginType: savedIntent.loginType }), keepalive: true,
            });
            current = await response.json() as Session;
            if (!validSession(current) || typeof current.showGetButton !== 'boolean') {
              throw new RequestError('申请已提交，状态尚未确认，请重试查询。');
            }
            break;
          } catch (caught) {
            if (!active()) return;
            if (caught instanceof RequestError && (caught.code === 'ACTIVE_LOGIN_SESSION' || retryable(caught))) {
              result = await readActive();
              current = result.session;
              if (current) break;
              if (retryable(caught) && attempt < 2 && savedIntent.expiresAt > Date.now()) {
                onRetry();
                await delay(1_000 * (attempt + 1), controller.signal);
                continue;
              }
            }
            throw caught;
          }
        }
        if (!active()) return;
        current = accept(current);
      }
      if (!active()) return;
      if (!current) { showInactive(result); return; }
      if (mode === 'refresh') {
        if (current.id !== requestedTaskId) throw new RequestError('当前任务已变化，请重新查询后再刷新二维码。');
        const response = await request(`/api/login-sessions/${encodeURIComponent(current.id)}/refresh`, controller.signal, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const refreshed = await response.json() as Session;
        if (!validSession(refreshed) || refreshed.id !== current.id) throw new RequestError('刷新状态暂时无法确认，请重试查询。');
        if (!active()) return;
        current = refreshed;
      }

      while (active()) {
        current = accept(current);
        if (current.loginAuthorized && current.status !== 'failed') {
          confirmedTaskRef.current = current.id;
          setConfirmedTaskId(current.id);
          setPhase('login_confirmed');
          setRetrying(false);
          return;
        }
        if (!isLive(current)) {
          const ended = expireLoginSession(current);
          accept(ended);
          setPhase(ended.status);
          setError(ended.status === 'failed' || ended.errorCode === 'queue_timeout' ? loginFailure(ended.errorCode).error : '');
          setRetrying(false);
          updateAvailability(true);
          return;
        }
        // Capture receipt only ends QR presentation. Game authorization, its
        // deadline and task execution still arrive through their own signals.
        if (current.scanCaptured) {
          replaceQr(null);
          setPhase('qr_ready');
          setRetrying(false);
          return;
        }
        const path = `/api/login-sessions/${encodeURIComponent(current.id)}`;
        const sessionId = current.id;
        setPhase(current.status === 'qr_ready' ? 'preparing_qr' : current.status);
        setRetrying(false);
        if (current.status === 'qr_ready' && !current.refreshRequestId) {
          let response: Response;
          try { response = await retryRead(`${path}/qr`, controller.signal, onRetry); }
          catch (caught) {
            if (!(caught instanceof RequestError) || caught.status !== 409) throw caught;
            await delay(500, controller.signal);
            const updated = await (await retryRead(path, controller.signal, onRetry)).json() as Session;
            if (!validSession(updated) || updated.id !== sessionId) throw new RequestError('二维码状态暂时无法确认，请重试查询。');
            current = updated;
            continue;
          }
          if (!(response.headers.get('content-type') ?? '').toLowerCase().startsWith('image/png')) {
            throw new RequestError('二维码图片暂时无法读取，请重试查询。');
          }
          const blob = await response.blob();
          if (!active()) return;
          if (!isLive(current)) continue;
          if (!blob.size) throw new RequestError('二维码图片为空，请重试查询。');
          replaceQr(URL.createObjectURL(blob));
          setPhase('qr_ready');
          setRetrying(false);
          return;
        }
        const interval = Number.isFinite(current.pollAfterMs) ? Math.min(5_000, Math.max(500, current.pollAfterMs!)) : 1_000;
        await delay(interval, controller.signal);
        let response: Response;
        try { response = await retryRead(path, controller.signal, onRetry); }
        catch (caught) {
          if (!active()) return;
          if (caught instanceof RequestError && [404, 410].includes(caught.status)) {
            const ended = expireLoginSession(current);
            accept(ended);
            setPhase('expired');
            setError(ended.errorCode === 'queue_timeout' ? loginFailure(ended.errorCode).error : '');
            setRetrying(false);
            updateAvailability(true);
            return;
          }
          throw caught;
        }
        const next = await response.json() as Session;
        if (!validSession(next) || next.id !== sessionId || typeof next.showGetButton !== 'boolean') {
          throw new RequestError('登录申请状态暂时无法确认，请重试查询。');
        }
        current = next;
      }
    } catch (caught) {
      if (!active()) return;
      replaceQr(null);
      updateAvailability(false);
      if (caught instanceof RequestError && caught.status === 401) {
        setSession(null);
        sessionRef.current = null;
        setPhase('idle');
        unauthorizedRef.current();
      } else {
        setPhase('query_failed');
        setError(caught instanceof RequestError ? caught.message : '申请状态查询失败，请重试查询。');
      }
      setRetrying(false);
    } finally {
      if (generationRef.current === generation) runningRef.current = false;
    }
  }, [userId, replaceQr, updateAvailability]);

  useEffect(() => {
    generationRef.current += 1;
    controllerRef.current?.abort();
    runningRef.current = false;
    expiryCheckedRef.current = null;
    replaceQr(null);
    setSession(null);
    sessionRef.current = null;
    setOwnerId(userId);
    setPhase(userId ? 'restoring' : 'idle');
    lastRaidMode.current = undefined;
    setError('');
    setRetrying(false);
    const savedIntent = userId ? readPending(userId) : null;
    setPendingUntil(savedIntent?.expiresAt ?? null);
    setUserOptions(savedIntent?.userOptions ?? (userId && guestMainTask.current !== 'daily'
      ? withMainTask(DEFAULT_USER_OPTIONS, guestMainTask.current) : { ...DEFAULT_USER_OPTIONS }));
    if (userId) guestMainTask.current = 'daily';
    setLoginType(savedIntent?.loginType ?? DEFAULT_LOGIN_TYPE);
    setAcceptedRevision(0);
    confirmedTaskRef.current = null;
    setConfirmedTaskId(null);
    restoredRef.current = false;
    // Only a complete task snapshot can establish whether another task may start.
    updateAvailability(false);
    const clock = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      generationRef.current += 1;
      controllerRef.current?.abort();
      runningRef.current = false;
      if (qrUrlRef.current) URL.revokeObjectURL(qrUrlRef.current);
      qrUrlRef.current = null;
      clearInterval(clock);
    };
  }, [userId, replaceQr, updateAvailability]);

  const restoreTask = useCallback((task: RunTask | null, snapshot: TaskRun | null) => {
    if (!userId || restoredRef.current || (task && !snapshot)) return;
    restoredRef.current = true;
    // A saved submission can be newer than the last finished run.
    if (!task || (snapshot && isRunTerminal(snapshot.status) && readPending(userId))) {
      setPhase('idle'); setError(''); setRetrying(false); updateAvailability(true); return;
    }
    setUserOptions(parseUserOptions(task.userOptions) ?? { ...DEFAULT_USER_OPTIONS });
    setLoginType(parseLoginType(task.loginType) ?? DEFAULT_LOGIN_TYPE);
    const status = snapshot!.status;
    if (!isRunTerminal(status) && !['finishing_login', 'running_daily'].includes(status)) {
      void run('resume', task);
      return;
    }
    const authorized = Boolean(snapshot?.authorizedAt || snapshot?.startedAt || ['finishing_login', 'running_daily'].includes(status));
    const value: Session = { ...task, simulation: true, runStatus: status,
      status: isRunTerminal(status) ? status === 'expired' || status === 'completed' ? 'expired' : 'failed' : 'qr_ready',
      ...(authorized ? { loginAuthorized: true } : {}), ...(snapshot?.scanCapturedAt ? { scanCaptured: true } : {}),
      ...(snapshot?.errorCode ? loginFailure(snapshot.errorCode) : {}) };
    sessionRef.current = value;
    setSession(value);
    setPhase(authorized && value.errorCode !== 'user_cancelled' ? 'login_confirmed' : value.status);
    if (authorized) { confirmedTaskRef.current = value.id; setConfirmedTaskId(value.id); }
    setError(isRunTerminal(status) && snapshot?.errorCode ? loginFailure(snapshot.errorCode).error : '');
    updateAvailability(isRunTerminal(status));
  }, [userId, run, updateAvailability]);

  const failTaskRestore = useCallback(() => {
    if (restoredRef.current) return;
    setPhase('query_failed');
    setError('任务状态暂时无法确认，请重试查询任务。');
    updateAvailability(false);
  }, [updateAvailability]);

  const expiry = session && session.id === confirmedTaskId ? null
    : pendingUntil ?? (session && !['failed', 'expired'].includes(session.status) ? Date.parse(session.expiresAt) : null);
  useEffect(() => {
    if (!userId || ownerId !== userId || !expiry || now < expiry || expiryCheckedRef.current === expiry) return;
    expiryCheckedRef.current = expiry;
    generationRef.current += 1;
    controllerRef.current?.abort();
    runningRef.current = false;
    replaceQr(null);
    if (sessionRef.current && !['failed', 'expired'].includes(sessionRef.current.status)) {
      // The worker may have claimed a queued task just before its queue deadline.
      // Re-read its authoritative occupancy deadline before marking it expired.
      void run('query');
      return;
    }
    if (sessionRef.current) {
      const ended = expireLoginSession(sessionRef.current);
      sessionRef.current = ended;
      setSession(ended);
    }
    setPendingUntil(null);
    setPhase('expired');
    setError(sessionRef.current?.errorCode === 'queue_timeout' ? loginFailure('queue_timeout').error : '');
    setRetrying(false);
    updateAvailability(true);
  }, [userId, ownerId, expiry, now, replaceQr, updateAvailability, run]);

  function startLogin() {
    if (!userId || !canCreateRef.current || runningRef.current) return;
    updateAvailability(false);
    try {
      const timestamp = Date.now();
      const intent = readPending(userId) || {
        requestId: crypto.randomUUID(), createdAt: timestamp, expiresAt: timestamp + intentLifetimeMs,
        userOptions: userOptions.mainTask === 'team_raid' ? withMainTask(userOptions, 'team_raid') : { ...userOptions }, loginType,
      };
      // This synchronous write precedes every await and POST, including an immediate page reload.
      localStorage.setItem(pendingKey(userId), JSON.stringify(intent));
      setPendingUntil(intent.expiresAt);
      setUserOptions(intent.userOptions);
      setLoginType(intent.loginType);
      void run('recover');
    } catch {
      setPhase('query_failed');
      setError('浏览器无法保存本次申请，请允许网站存储后重试查询。');
    }
  }
  function handleQrError() {
    if (sessionRef.current?.id === confirmedTaskRef.current) return;
    replaceQr(null);
    updateAvailability(false);
    setPhase('query_failed');
    setError('二维码图片加载失败，请重试查询。');
  }
  const finishCancellation = useCallback((taskId: string) => {
    const current = sessionRef.current;
    if (!userId || current?.id !== taskId) return;
    generationRef.current += 1;
    controllerRef.current?.abort();
    runningRef.current = false;
    replaceQr(null);
    const ended: Session = { ...current, status: 'failed', runStatus: 'interrupted', ...loginFailure('user_cancelled') };
    sessionRef.current = ended;
    setSession(ended);
    setPhase('failed');
    setRetrying(false);
    setError('');
    setPendingUntil(null);
    updateAvailability(true);
  }, [userId, replaceQr, updateAvailability]);
  async function cancelApplication(taskId: string, signal: AbortSignal) {
    try {
      const response = await request(`/api/login-sessions/${encodeURIComponent(taskId)}/cancel`, signal, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const result = await response.json();
      if (result.taskId !== taskId || result.status !== 'interrupted') throw new RequestError('取消结果尚未确认，请重试。');
      if (!signal.aborted) finishCancellation(taskId);
    } catch (caught) {
      if (caught instanceof RequestError && caught.status === 401) unauthorizedRef.current();
      throw caught;
    }
  }
  const confirmLogin = useCallback((taskId: string, finished = false) => {
    if (!userId || sessionRef.current?.id !== taskId || sessionRef.current.errorCode === 'user_cancelled') return;
    updateAvailability(finished);
    if (confirmedTaskRef.current === taskId) return;
    confirmedTaskRef.current = taskId;
    setConfirmedTaskId(taskId);
    generationRef.current += 1;
    controllerRef.current?.abort();
    runningRef.current = false;
    replaceQr(null);
    setPendingUntil(null);
    setPhase('login_confirmed');
    setError('');
    setRetrying(false);
  }, [userId, replaceQr, updateAvailability]);
  useEffect(() => {
    if (!userId || ownerId !== userId || phase !== 'qr_ready' || !session) return;
    const controller = new AbortController();
    let checking = false;
    const timer = window.setInterval(async () => {
      if (checking || runningRef.current) return;
      checking = true;
      try {
        const response = await request(`/api/login-sessions/${encodeURIComponent(session.id)}`, controller.signal);
        const next = await response.json() as Session;
        if (controller.signal.aborted || !validSession(next) || next.id !== session.id) return;
        if (next.errorCode === 'user_cancelled') finishCancellation(next.id);
        else if (next.loginAuthorized) confirmLogin(next.id);
        else if (next.scanCaptured && isLive(next)) { sessionRef.current = next; setSession(next); replaceQr(null); }
        else if (!isLive(next)) {
          // The active endpoint intentionally omits ended tasks. Retain the
          // authoritative terminal response before asking it for availability.
          sessionRef.current = next;
          setSession(next);
          void run('query');
        } else if (next.refreshRequestId || next.qrRevision !== session.qrRevision) void run('query');
      } catch { /* Existing task/log polling and the deadline remain active. */ }
      finally { checking = false; }
    }, 2000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [userId, ownerId, phase, session, confirmLogin, finishCancellation, run, replaceQr]);
  const currentOwner = Boolean(userId && ownerId === userId);
  const visiblePhase = currentOwner ? phase : 'idle';
  const visibleSession = currentOwner ? session : null;
  const pending = ['restoring', 'submitting', 'queued', 'starting_emulator', 'opening_game', 'preparing_qr'].includes(visiblePhase);
  const remainingSeconds = currentOwner && expiry ? Math.max(0, Math.ceil((expiry - now) / 1_000)) : 0;
  const countdown = `${Math.floor(remainingSeconds / 60).toString().padStart(2, '0')}:${(remainingSeconds % 60).toString().padStart(2, '0')}`;
  const canResumePending = currentOwner && pendingUntil !== null && pendingUntil > now;
  const canEditUserOptions = currentOwner && showGetButton && !pending && !canResumePending;
  return {
    acceptedRevision: currentOwner ? acceptedRevision : 0,
    restoreTask, failTaskRestore,
    phase: visiblePhase, session: visibleSession, qrUrl: currentOwner ? qrUrl : null,
    error: currentOwner ? error : '', retrying: currentOwner && retrying, pending,
    showGetButton: currentOwner && showGetButton, canRetryQuery: currentOwner && visiblePhase === 'query_failed', canResumePending,
    remainingSeconds, countdown, isError: ['failed', 'expired', 'query_failed'].includes(visiblePhase),
    statusLabel: pending && visibleSession?.refreshRequestId ? '正在刷新二维码，请稍候' : statusLabels[visiblePhase], startLogin, confirmLogin,
    refreshQr: () => run('refresh'),
    canCancel: visibleSession && !showGetButton && !['failed', 'expired'].includes(visibleSession.status)
      && now < Date.parse(visibleSession.createdAt) + CANCELLATION_WINDOW_MS,
    cancelApplication, finishCancellation,
    userOptions: currentOwner || !userId ? userOptions : DEFAULT_USER_OPTIONS, canEditUserOptions,
    setMainTask: (mainTask: MainTask) => {
      if ((!userId || canEditUserOptions) && !runningRef.current && mainTasks.includes(mainTask)) {
        if (!userId) guestMainTask.current = mainTask;
        // 只保留当前账号在当前页面的选择。切到其他主任务时不向接口携带副本字段。
        if (currentOwner && userOptions.mainTask === 'team_raid') lastRaidMode.current = userOptions.teamRaidMode;
        const saved = currentOwner && mainTask === 'team_raid' ? lastRaidMode.current : undefined;
        setUserOptions(previous => withMainTask(saved ? { ...previous, teamRaidMode: saved } : previous, mainTask));
      }
    },
    loginType: currentOwner ? loginType : DEFAULT_LOGIN_TYPE,
    setLoginType: (value: LoginType) => {
      if (canEditUserOptions && !runningRef.current && parseLoginType(value)) setLoginType(value);
    },
    setEquipmentStamina: (equipmentStamina: boolean) => {
      if (canEditUserOptions && !runningRef.current) setUserOptions(previous => ({ ...previous, equipmentStamina }));
    },
    setTeamRaid: (teamRaidMode: TeamRaidMode) => {
      if (!canEditUserOptions || runningRef.current) return;
      setUserOptions(previous => previous.mainTask === 'team_raid' ? withMainTask({ ...previous, teamRaidMode }, 'team_raid') : previous);
    },
    setSecretRealmMode: (secretRealmMode: SecretRealmMode) => {
      if (canEditUserOptions && !runningRef.current && secretRealmModes.includes(secretRealmMode)) {
        setUserOptions(previous => ({ ...previous, secretRealmMode }));
      }
    },
    retryQuery: () => run(userId && readPending(userId) ? 'recover' : 'query'), handleQrError,
  };
}
