import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import { ChevronRight, History, Scroll, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import './task-sheet.css';

interface TaskSheetTabsProps {
  logCount: number;
  children: ReactNode;
  history: (showLogs: () => void) => ReactNode;
}

function TaskSheetTabs({ logCount, children, history }: TaskSheetTabsProps) {
  const [tab, setTab] = useState('logs');
  const [visitedHistory, setVisitedHistory] = useState(false);
  const logsTab = useRef<HTMLButtonElement>(null);

  return (
    <Tabs className="task-sheet-tabs" value={tab} onValueChange={value => {
      setTab(value);
      if (value === 'history') setVisitedHistory(true);
    }}>
      <TabsList variant="line" className="task-sheet-tabs-list" aria-label="任务记录分类">
        <TabsTrigger ref={logsTab} value="logs" aria-label="实时终端日志" aria-description={logCount > 0 ? `${logCount} 条日志` : undefined}>
          实时终端日志{logCount > 0 && <span>({logCount})</span>}
        </TabsTrigger>
        <TabsTrigger value="history">历史任务清单</TabsTrigger>
      </TabsList>
      <TabsContent value="logs" className="task-sheet-body">{children}</TabsContent>
      <TabsContent value="history" className="task-sheet-body" forceMount hidden={tab !== 'history'}>
        {visitedHistory && history(() => {
          setTab('logs');
          logsTab.current?.focus();
        })}
      </TabsContent>
    </Tabs>
  );
}

export function MobileTaskSheet({ open, onOpenChange, children, history, logCount, triggerRef }: TaskSheetTabsProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const gesture = useRef<{ y: number; time: number; distance: number } | null>(null);
  const suppressClick = useRef(false);
  const [drag, setDrag] = useState(0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!open) { gesture.current = null; setDrag(0); setDragging(false); }
  }, [open]);

  const resetGesture = () => { gesture.current = null; setDrag(0); setDragging(false); };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button ref={triggerRef} type="button" variant="outline" className="mobile-task-toggle task-sheet-toggle w-full gap-2" aria-label="任务进度与记录">
          <Scroll aria-hidden="true" /><span>任务进度与记录</span><ChevronRight aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent className="mobile-task-sheet task-drawer" overlayClassName="task-drawer-overlay"
        showCloseButton={false} data-dragging={dragging} aria-describedby={undefined}
        onOpenAutoFocus={() => {
          const active = document.activeElement;
          opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
        }}
        onCloseAutoFocus={event => {
          if (opener.current?.isConnected) {
            event.preventDefault();
            opener.current.focus({ preventScroll: true });
          }
          opener.current = null;
        }}
        style={{ '--sheet-drag': `${drag}px` } as CSSProperties}>
        <button type="button" className="task-sheet-grip" aria-label="关闭任务进度，可下滑关闭" onClick={() => {
          if (suppressClick.current) { suppressClick.current = false; return; }
          onOpenChange(false);
        }}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            suppressClick.current = false;
            gesture.current = { y: event.clientY, time: performance.now(), distance: 0 };
            setDragging(true);
          }}
          onPointerMove={event => {
            if (!gesture.current) return;
            const distance = Math.max(0, event.clientY - gesture.current.y);
            gesture.current.distance = distance;
            if (distance > 6) suppressClick.current = true;
            setDrag(distance);
          }}
          onPointerUp={event => {
            if (!gesture.current) return;
            const { distance, time } = gesture.current;
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            if (distance > 100 || distance > 36 && distance / Math.max(1, performance.now() - time) > 0.5) onOpenChange(false);
            resetGesture();
          }}
          onPointerCancel={() => { suppressClick.current = false; resetGesture(); }}
          onLostPointerCapture={resetGesture}>
          <span aria-hidden="true" />
        </button>
        <DialogHeader className="task-sheet-heading">
          <DialogTitle><History aria-hidden="true" />任务进度与记录</DialogTitle>
        </DialogHeader>
        <DialogClose asChild><Button variant="ghost" size="icon" className="task-sheet-close" aria-label="关闭任务进度"><X aria-hidden="true" /></Button></DialogClose>
        <TaskSheetTabs logCount={logCount} history={history}>{children}</TaskSheetTabs>
      </DialogContent>
    </Dialog>
  );
}
