import { useEffect, useRef, useState } from 'react';
import { Check, ImagePlus, MessageSquarePlus, RefreshCw, Send, X } from 'lucide-react';
import { AdminError, AdminLoading } from '@/components/admin-common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { adminRequest, AdminRequestError, formatAdminDate } from '@/lib/admin';
import { FEEDBACK_IMAGE_BYTES, FEEDBACK_IMAGE_LIMIT, FEEDBACK_IMAGE_PREFIX, FEEDBACK_TEXT_LIMIT,
  feedbackStatuses, type FeedbackDecision, type FeedbackPage } from '../../shared/feedback';

const labels = { new: '提建议', all: '我的反馈', pending: '待审核', accepted: '已采纳', rejected: '已拒绝' };
type View = keyof typeof labels;

// Re-encode locally to strip photo metadata and fit a full submission within the API request limit.
async function prepareImage(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('请选择 JPG、PNG 或 WebP 图片。');
  if (file.size > 15 * 1024 * 1024) throw new Error('每张原图最大 15 MB，请先裁剪后再上传。');
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    for (const limit of [1600, 1200, 900]) {
      const scale = Math.min(1, limit / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/jpeg', 0.86);
      if (data.startsWith(FEEDBACK_IMAGE_PREFIX) && data.length - FEEDBACK_IMAGE_PREFIX.length <= FEEDBACK_IMAGE_BYTES * 4 / 3) return data;
    }
    throw new Error('图片太大，请先裁剪后再上传。');
  } finally { image.close(); }
}

export function FeedbackEntry({ disabled, onLogin, onAccessLost }: {
  disabled: boolean; onLogin?: () => void; onAccessLost: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <Button ref={trigger} type="button" variant="ghost" size="sm" className="scene-nav-button feedback-entry" disabled={disabled}
      aria-label="意见反馈" title="意见反馈" onClick={onLogin ?? (() => setOpen(true))}>
      <MessageSquarePlus aria-hidden="true" /><span>意见反馈</span>
    </Button>
    {open && <FeedbackDialog onClose={() => setOpen(false)} onAccessLost={onAccessLost} returnFocus={() => trigger.current?.focus()} />}
  </>;
}

export function FeedbackDialog({ admin = false, onClose, onAccessLost, returnFocus }: {
  admin?: boolean; onClose: () => void; onAccessLost: () => void; returnFocus: () => void;
}) {
  const [view, setView] = useState<View>(admin ? 'pending' : 'new');
  const [content, setContent] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [preview, setPreview] = useState<string>();
  const [page, setPage] = useState(1);
  const [list, setList] = useState<FeedbackPage>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [review, setReview] = useState<{ id: string; decision: FeedbackDecision }>();
  const input = useRef<HTMLInputElement>(null);
  const writing = view === 'new';
  const views: readonly View[] = admin ? feedbackStatuses : ['new', 'all'];
  const path = admin ? '/api/admin/feedback' : '/api/feedback';

  useEffect(() => {
    if (view === 'new') return;
    const request = new AbortController();
    setLoading(true);
    adminRequest(`${path}?status=${view}&page=${page}`, request.signal).then(data => {
      const result = data as FeedbackPage;
      if (!Array.isArray(result?.items)) throw new Error('反馈列表格式无效。');
      if (request.signal.aborted) return;
      if (!result.items.length && page > 1) setPage(page - 1);
      else setList(result);
    }).catch(caught => {
      if (request.signal.aborted) return;
      if (caught instanceof AdminRequestError && [401, 403].includes(caught.status)) onAccessLost();
      else setError('反馈暂时无法读取，请刷新重试。');
    }).finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [view, path, page, revision, onAccessLost]);

  function navigate(next: View, nextPage = 1) {
    setReview(undefined);
    setNotice('');
    setError('');
    setList(undefined);
    setPage(nextPage);
    setView(next);
    setRevision(value => value + 1);
  }

  async function addPictures(files: File[]) {
    if (!files.length) return;
    if (files.length + images.length > FEEDBACK_IMAGE_LIMIT) {
      setError(`每条反馈最多添加 ${FEEDBACK_IMAGE_LIMIT} 张图片。`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const next = [...images];
      for (const file of files) next.push(await prepareImage(file));
      setImages(next);
    } catch (caught) {
      setError(caught instanceof Error && !(caught instanceof DOMException) ? caught.message : '图片无法读取，请换一张重试。');
    } finally { setBusy(false); }
  }

  async function submit() {
    if (busy || (admin && !review)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const target = review ? `${path}/${review.id}/review` : path;
      const body = review ? { decision: review.decision } : { content: content.trim(), images };
      await adminRequest(target, new AbortController().signal, 'POST', body, 30_000);
      setContent('');
      setImages([]);
      navigate(review ? view : 'all', review ? page : 1);
      setNotice(review ? `反馈${labels[review.decision]}。` : '已提交，等待管理员审核。');
    } catch (caught) {
      if (caught instanceof AdminRequestError && [401, 403].includes(caught.status)) { onAccessLost(); return; }
      if (caught instanceof AdminRequestError && caught.status === 409) navigate(view, page);
      setError(caught instanceof AdminRequestError ? caught.message : '操作结果暂未确认，请查看反馈记录后再试。');
    } finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="auth-dialog flex max-h-[88dvh] flex-col gap-4 p-5 sm:max-w-lg sm:p-6"
      onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
      <DialogHeader className="shrink-0 pr-7">
        <DialogTitle className="flex items-center gap-2 text-lg font-semibold">
          <MessageSquarePlus aria-hidden="true" />{admin ? '意见反馈审核' : '意见反馈'}
        </DialogTitle>
        <DialogDescription>{admin ? '审核结果会显示在提交人的反馈记录里。' : '网站哪里不方便？欢迎告诉我们。只有你和管理员能查看反馈。'}</DialogDescription>
      </DialogHeader>
      <div role="group" aria-label={admin ? '筛选反馈状态' : '反馈操作'} className="flex shrink-0 flex-wrap items-center gap-1.5">
        {views.map(value => <Button type="button" key={value} variant={value === view ? 'default' : 'outline'}
          disabled={busy} aria-pressed={value === view} size="sm" className="h-9" onClick={() => navigate(value)}>{labels[value]}</Button>)}
        {!writing && <Button type="button" variant="ghost" size="icon" aria-label="刷新反馈" title="刷新反馈" disabled={busy || loading}
          className="ml-auto" onClick={() => navigate(view, page)}><RefreshCw aria-hidden="true" /></Button>}
      </div>
      <div className="min-h-0 space-y-3 overflow-y-auto -mx-1 px-1 py-1">
        <AdminError message={error} />
        {notice && <p role="status" className="text-sm font-medium text-primary">{notice}</p>}
        {writing ? <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <div className="space-y-2">
            <div className="flex justify-between">
              <label htmlFor="feedback-content" className="font-medium">改进建议</label>
              <span className="text-xs text-muted-foreground">{content.length} / {FEEDBACK_TEXT_LIMIT}</span>
            </div>
            <textarea id="feedback-content" className="block min-h-32 w-full resize-y rounded-xl border border-input bg-white/60 p-3 text-base leading-6 outline-primary sm:text-sm"
              placeholder="比如在哪一步遇到了问题，希望怎么改进…" maxLength={FEEDBACK_TEXT_LIMIT}
              value={content} disabled={busy} onChange={event => setContent(event.target.value)} />
          </div>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              {images.map((src, index) => <div key={index} className="relative">
                <button type="button" onClick={() => setPreview(src)}><img className="size-16 rounded-lg border object-cover" src={src} alt={`预览图片 ${index + 1}`} /></button>
                <Button type="button" variant="outline" size="icon-xs" className="absolute -right-1.5 -top-1.5 rounded-full"
                  aria-label={`移除图片 ${index + 1}`} disabled={busy} onClick={() => setImages(images.filter((_, i) => i !== index))}><X /></Button>
              </div>)}
              <input ref={input} type="file" hidden multiple accept="image/jpeg,image/png,image/webp" onChange={event => {
                void addPictures(Array.from(event.target.files ?? []));
                event.target.value = '';
              }} />
              {images.length < FEEDBACK_IMAGE_LIMIT && <Button type="button" variant="outline" className="h-10 gap-2 border-dashed"
                disabled={busy} onClick={() => input.current?.click()}><ImagePlus aria-hidden="true" />添加图片</Button>}
            </div>
            <p className="text-xs leading-5 text-muted-foreground">最多 {FEEDBACK_IMAGE_LIMIT} 张 JPG、PNG 或 WebP，每张不超过 15 MB。请遮挡二维码和账号等隐私信息。</p>
          </div>
          <Button type="submit" className="h-11 w-full" disabled={busy || (!content.trim() && !images.length)}>
            {busy ? <Spinner aria-hidden="true" /> : <Send aria-hidden="true" />}提交反馈
          </Button>
        </form> : loading ? <AdminLoading label="正在读取反馈…" /> : list && <>
          {!list.items.length && <p className="py-10 text-center text-muted-foreground">{admin ? `暂无${labels[view]}的反馈` : '你还没有提交过反馈。'}</p>}
          {list.items.map(item => <article key={item.id} className="space-y-3 rounded-xl border bg-white/45 p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={item.status === 'accepted' ? 'default' : item.status === 'rejected' ? 'destructive' : 'secondary'}>{labels[item.status]}</Badge>
              {admin && <strong className="break-all">{item.username}</strong>}
              <time className="ml-auto text-xs text-muted-foreground" dateTime={item.createdAt}>{formatAdminDate(item.createdAt)}</time>
            </div>
            {item.content && <p className="whitespace-pre-wrap break-all leading-6">{item.content}</p>}
            {item.imageCount > 0 && <div className="flex flex-wrap gap-2">
              {Array.from({ length: item.imageCount }, (_, i) => {
                const src = `/api/feedback/${item.id}/images/${i + 1}`;
                return <button type="button" className="cursor-zoom-in" key={i} onClick={() => setPreview(src)}>
                  <img src={src} loading="lazy" alt={`查看反馈图片 ${i + 1}`} className="size-16 rounded-lg border object-cover" />
                </button>;
              })}
            </div>}
            {item.reviewedAt && <p className="text-xs text-muted-foreground">审核于 {formatAdminDate(item.reviewedAt)}</p>}
            {admin && item.status === 'pending' && <div className="flex flex-wrap gap-2 border-t pt-3">
              {review?.id === item.id ? <>
                <Button disabled={busy} variant={review.decision === 'accepted' ? 'default' : 'destructive'} onClick={() => void submit()}>
                  {busy && <Spinner />}确认{review.decision === 'accepted' ? '采纳' : '拒绝'}
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => setReview(undefined)}>取消</Button>
              </> : <>
                <Button disabled={busy} onClick={() => setReview({ id: item.id, decision: 'accepted' })}><Check />采纳</Button>
                <Button disabled={busy} variant="outline" onClick={() => setReview({ id: item.id, decision: 'rejected' })}><X />拒绝</Button>
              </>}
            </div>}
          </article>)}
        </>}
      </div>
      {list && (list.hasMore || page > 1) && <div className="flex items-center justify-between gap-2 border-t pt-3 text-xs">
        <Button variant="outline" size="sm" disabled={busy || page === 1} onClick={() => navigate(view, page - 1)}>上一页</Button>
        第 {page} 页
        <Button variant="outline" size="sm" disabled={busy || !list.hasMore} onClick={() => navigate(view, page + 1)}>下一页</Button>
      </div>}
      {preview && <Dialog open onOpenChange={open => { if (!open) setPreview(undefined); }}>
        <DialogContent className="max-w-[94vw] p-2 pt-10 sm:max-w-4xl" aria-describedby={undefined}>
          <DialogTitle className="sr-only">图片预览</DialogTitle>
          <img src={preview} alt="反馈图片" className="mx-auto max-h-[78dvh] object-contain" />
        </DialogContent>
      </Dialog>}
    </DialogContent>
  </Dialog>;
}
