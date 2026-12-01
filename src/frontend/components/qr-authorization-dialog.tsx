import { useRef } from 'react';
import { Check, CircleAlert, CircleDot, LoaderCircle, RefreshCw, ScanLine, TimerOff, X } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from '@/components/ui/dialog';
import type { Phase, Session } from '@/hooks/use-login-session';
import type { deriveTaskProgress } from '@/lib/task-progress';
import { villageCopy } from '@/lib/village-copy';
import './qr-authorization-dialog.css';

const stepIcons = { completed: Check, failed: CircleAlert, active: LoaderCircle, pending: CircleDot };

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
  onImageError: () => void;
  onRefresh?: () => void;
  onRetry?: () => void;
  onViewProgress?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  error?: string | null;
  returnFocus?: () => HTMLElement | null;
}

export function QrAuthorizationDialog({
  open, onOpenChange, phase, progress, session, qrUrl, channelLabel, scanApp, remainingSeconds, countdown,
  authorized, scanCaptured, ended, onImageError, onRefresh, onRetry, onViewProgress, retryLabel, retrying,
  error, returnFocus,
}: QrAuthorizationDialogProps) {
  const opener = useRef<HTMLElement | null>(null);
  const openingProgress = useRef(false);
  const scanned = authorized || scanCaptured;
  const queryFailed = phase === 'query_failed';
  const ready = phase === 'qr_ready' && qrUrl && remainingSeconds > 0 && !ended && !scanned;
  const failed = ended ? progress.tone === 'danger' : !scanned && (phase === 'failed' || phase === 'expired');
  const stage = failed ? 'failed' : ended ? 'result' : scanned ? 'scanned' : queryFailed ? 'retry' : ready ? 'ready' : 'pending';
  const status = queryFailed ? '申请状态暂时无法确认' : progress.summary;
  const hint = ready ? villageCopy.scanHint : queryFailed ? error || progress.hint : progress.hint;
  const currentSession = progress.taskId === session?.id ? session : null;
  const duration = currentSession ? (Date.parse(currentSession.expiresAt) - Date.parse(currentSession.loginStartedAt ?? currentSession.createdAt)) / 1000 : 0;
  const fraction = duration > 0 ? Math.min(1, remainingSeconds / duration) : 0;
  const showTimer = remainingSeconds > 0 && !scanned && !ended;
  const Icon = failed ? (phase === 'expired' ? TimerOff : CircleAlert) : queryFailed ? CircleAlert : scanned ? Check : ended ? ScanLine : LoaderCircle;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="qr-auth-overlay" />
        <DialogPrimitive.Content className="qr-auth-dialog" data-stage={stage}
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
              <span className="qr-auth-seal"><Icon aria-hidden="true" /></span><strong>{status}</strong>
            </div>
          )}
          <div className="qr-auth-status">
            <div>
              {ready && <p className="qr-auth-waiting" role="status"><i aria-hidden="true" />{villageCopy.waitingForScan.replace('{app}', scanApp)}</p>}
              {retrying && !ready && !ended && !scanned && <p role="status">连接暂时中断，正在重试…</p>}
              {progress.taskId && <p className="qr-auth-id">申请编号 <code title={progress.taskId}>{progress.taskId}</code></p>}
            </div>
            {showTimer && <span className="qr-auth-clock" role="timer" aria-label={`剩余 ${remainingSeconds} 秒`}>
              <svg viewBox="0 0 42 42" aria-hidden="true"><circle cx="21" cy="21" r="18" />
                {duration > 0 && <circle className="qr-auth-time-left" cx="21" cy="21" r="18" pathLength="100" strokeDasharray="100" strokeDashoffset={100 * (1 - fraction)} />}</svg>
              <span>{countdown}</span>
            </span>}
          </div>
          <ol className="qr-auth-steps" aria-label="授权进度">
            {progress.steps.map(step => {
              const waitingForScan = step.id === 'qr' && ready;
              const state = waitingForScan ? 'active' : step.state;
              const title = step.id === 'qr' && (ready || scanned) ? villageCopy.helpSteps[1][0] : step.title;
              const StepIcon = stepIcons[state];
              return <li key={step.id} data-state={state} aria-current={state === 'active' ? 'step' : undefined}>
                <StepIcon aria-hidden="true" />{title}
              </li>;
            })}
          </ol>
          <footer className="qr-auth-actions">
            {!ended && !scanned && onRefresh && <button type="button" onClick={onRefresh}><RefreshCw aria-hidden="true" />刷新二维码</button>}
            {queryFailed && onRetry && <button type="button" onClick={onRetry}><RefreshCw aria-hidden="true" />{retryLabel ?? '重试连接'}</button>}
            {(scanned || ended) && onViewProgress && <button type="button" onClick={() => {
              openingProgress.current = true;
              onViewProgress();
            }}>{villageCopy.viewProgress}</button>}
            <DialogClose className="qr-auth-primary">{villageCopy.closeQr}</DialogClose>
          </footer>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
