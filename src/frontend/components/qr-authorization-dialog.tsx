import { useRef, type ReactNode } from 'react';
import { Check, CircleAlert, LoaderCircle, RefreshCw, ScanLine, TimerOff, X, Zap } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from '@/components/ui/dialog';
import type { Phase, Session } from '@/hooks/use-login-session';
import type { deriveTaskProgress } from '@/lib/task-progress';
import { villageCopy } from '@/lib/village-copy';
import './qr-authorization-dialog.css';

const stepIcons = { completed: Check, failed: CircleAlert, active: LoaderCircle, pending: ScanLine };

interface QrAuthorizationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  phase: Phase;
  progress: ReturnType<typeof deriveTaskProgress>;
  session: Session | null;
  qrUrl: string | null;
  channelLabel: string;
  scanApp: string;
  remainingSeconds: number;
  countdown: string;
  authorized: boolean;
  scanCaptured: boolean;
  ended: boolean;
  pendingLabel: string;
  onImageError: () => void;
  onRefresh?: () => void;
  cancelAction?: ReactNode;
  onRetry?: () => void;
  onViewProgress?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  error?: string | null;
  returnFocus?: () => HTMLElement | null;
}

export function QrAuthorizationDialog({
  open, onOpenChange, phase, progress, session, qrUrl, channelLabel, scanApp, remainingSeconds, countdown,
  authorized, scanCaptured, ended, pendingLabel, onImageError, onRefresh, onRetry, onViewProgress, retryLabel, retrying,
  error, returnFocus, cancelAction,
}: QrAuthorizationDialogProps) {
  const opener = useRef<HTMLElement | null>(null);
  const openingProgress = useRef(false);
  const scanned = authorized || scanCaptured;
  const queryFailed = phase === 'query_failed';
  const ready = phase === 'qr_ready' && qrUrl && remainingSeconds > 0 && !ended && !scanned;
  const failed = ended ? progress.tone === 'danger' : !scanned && (phase === 'failed' || phase === 'expired');
  const stage = failed ? 'failed' : ended ? 'result' : scanned ? 'scanned' : queryFailed ? 'retry' : ready ? 'ready' : 'pending';
  const success = !failed && (!ended || progress.tone === 'success') && (authorized || scanCaptured && !ended);
  const awaitingGame = success && !authorized;
  const status = queryFailed ? '申请状态暂时无法确认' : stage === 'pending' ? pendingLabel : progress.summary;
  const hint = ready ? villageCopy.scanHint : queryFailed ? error || progress.hint
    : awaitingGame ? '已收到扫码结果。'
      : success && !ended ? '授权成功，正在进入游戏。'
      : progress.hint;
  const currentSession = progress.taskId === session?.id ? session : null;
  const duration = currentSession ? (Date.parse(currentSession.expiresAt) - Date.parse(currentSession.loginStartedAt ?? currentSession.createdAt)) / 1000 : 0;
  const fraction = duration > 0 ? Math.min(1, remainingSeconds / duration) : 0;
  const showTimer = remainingSeconds > 0 && !scanned && !ended;
  const Icon = failed ? (phase === 'expired' ? TimerOff : CircleAlert) : queryFailed ? CircleAlert : scanned ? Check : ended ? ScanLine : LoaderCircle;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="qr-auth-overlay" />
        <DialogPrimitive.Content className="qr-auth-dialog" data-stage={stage} data-success={success || undefined}
          onOpenAutoFocus={() => {
            openingProgress.current = false;
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={event => {
            if (openingProgress.current) { event.preventDefault(); return; }
            const target = returnFocus?.() ?? opener.current;
            if (target?.isConnected) { event.preventDefault(); target.focus(); }
          }}>
          <DialogClose className="qr-auth-dismiss" aria-label="关闭扫码窗口"><X aria-hidden="true" /></DialogClose>
          <header className="qr-auth-heading">
            <DialogTitle>{villageCopy.qrTitle}</DialogTitle>
            <DialogDescription>{hint}</DialogDescription>
          </header>
          {ready ? (
            <div className="qr-auth-frame">
              <img src={qrUrl} alt={`火影忍者 ${channelLabel}登录二维码，请使用手机${scanApp}扫码授权`} onError={onImageError} />
              <i aria-hidden="true" className="qr-auth-corners" /><i aria-hidden="true" className="qr-auth-sweep" />
            </div>
          ) : (
            <div className="qr-auth-outcome" role="status">
              <span className="qr-auth-seal">{success ? <Check aria-hidden="true" strokeWidth={3} /> : <Icon aria-hidden="true" />}</span>
              <strong>{awaitingGame ? '扫码成功' : success && !ended ? '扫码成功 · 授权已接收' : status}</strong>
              {success && !ended && <p>{awaitingGame ? '正在登录游戏' : status}</p>}
              {success && <span className="qr-auth-success-bar" data-confirmed={authorized || undefined} aria-hidden="true"><span /></span>}
            </div>
          )}
          {!success && <div className="qr-auth-status">
            <div>
              {ready && <p className="qr-auth-waiting" role="status"><i aria-hidden="true" />等待扫码…</p>}
              {retrying && !ready && !ended && !scanned && <p role="status">连接暂时中断，正在重试…</p>}
              {progress.taskId && <p className="qr-auth-id">申请编号 <code title={progress.taskId}>{progress.taskId}</code></p>}
            </div>
            {showTimer && <span className="qr-auth-clock" role="timer" aria-label={`剩余 ${remainingSeconds} 秒`}>
              <svg viewBox="0 0 42 42" aria-hidden="true"><circle cx="21" cy="21" r="18" />
                {duration > 0 && <circle className="qr-auth-time-left" cx="21" cy="21" r="18" pathLength="100" strokeDasharray="100" strokeDashoffset={100 * (1 - fraction)} />}</svg>
              <span>{countdown}</span>
            </span>}
          </div>}
          {!success && <ol className="qr-auth-steps" aria-label="授权进度">
            {progress.steps.map(step => {
              const waitingForScan = step.id === 'qr' && ready;
              const state = waitingForScan ? 'active' : step.state;
              const title = ready ? { submission: '实例已分配', qr: '等待扫码确认', script: '进入游戏并执行任务' }[step.id] : step.title;
              const StepIcon = stepIcons[state];
              return <li key={step.id} data-state={state} aria-current={state === 'active' ? 'step' : undefined}>
                <StepIcon aria-hidden="true" />{title}
              </li>;
            })}
          </ol>}
          <footer className="qr-auth-actions">
            {!ended && !scanned && onRefresh && <button type="button" onClick={onRefresh}><RefreshCw aria-hidden="true" />刷新二维码</button>}
            {queryFailed && onRetry && <button type="button" onClick={onRetry}><RefreshCw aria-hidden="true" />{retryLabel ?? '重试连接'}</button>}
            {(scanned || ended) && onViewProgress && <button type="button" onClick={() => {
              openingProgress.current = true;
              onViewProgress();
            }}>{villageCopy.viewProgress}</button>}
            <DialogClose className="qr-auth-primary"><Zap aria-hidden="true" />{success ? '进入任务台' : '关闭'}</DialogClose>
          </footer>
          {cancelAction}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
