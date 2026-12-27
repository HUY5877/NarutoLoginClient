import { useEffect, useRef, useState } from 'react';
import { CircleStop } from 'lucide-react';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

export function CancelApplication({ taskName, onConfirm }: {
  taskName: string;
  onConfirm: (signal: AbortSignal) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try { await onConfirm(controller.signal); }
    catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '取消失败，请重试。');
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <AlertDialog onOpenChange={() => setError('')}>
    <div className="cancel-application">
      <span>提交后 10 分钟内可取消</span>
      <AlertDialogTrigger asChild>
        <button type="button"><CircleStop aria-hidden="true" />取消申请</button>
      </AlertDialogTrigger>
    </div>
    <AlertDialogContent className="auth-dialog cancel-application-dialog" onEscapeKeyDown={event => {
      if (busy) event.preventDefault();
    }}>
      <AlertDialogHeader>
        <AlertDialogTitle>取消「{taskName}」申请？</AlertDialogTitle>
        <AlertDialogDescription>取消后会停止本次任务，并关闭已分配的模拟器。再次运行需要重新扫码。</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>保留申请</AlertDialogCancel>
        <Button type="button" variant="destructive" disabled={busy} onClick={submit}>
          {busy && <Spinner aria-hidden="true" />}确认取消
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
