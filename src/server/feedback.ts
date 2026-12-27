import express from 'express';
import jpeg from 'jpeg-js';
import { FEEDBACK_IMAGE_BYTES, FEEDBACK_IMAGE_LIMIT, FEEDBACK_IMAGE_PREFIX, FEEDBACK_TEXT_LIMIT,
  feedbackStatuses } from '../shared/feedback.js';
import type { PgAuthStore } from './database.js';
import { ApiError } from './errors.js';

export type FeedbackStore = Pick<PgAuthStore, 'createFeedback' | 'listFeedback' | 'getFeedbackImage' | 'reviewFeedback'>;

function parseImage(value: unknown) {
  // The browser converts supported formats to a bounded JPEG. Validate the bytes, not just the data URL.
  const invalid = new ApiError(400, '图片无效或太大，请重新选择。');
  if (typeof value !== 'string' || !value.startsWith(FEEDBACK_IMAGE_PREFIX)) throw invalid;
  const data = value.slice(FEEDBACK_IMAGE_PREFIX.length);
  if (data.length > FEEDBACK_IMAGE_BYTES * 4 / 3) throw invalid;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw invalid;
  try {
    jpeg.decode(bytes, { maxResolutionInMP: 3, maxMemoryUsageInMB: 96, tolerantDecoding: false });
  } catch {
    throw invalid;
  }
  return data;
}

function parseFeedback(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => key !== 'content' && key !== 'images')) throw new ApiError(400, '反馈格式无效。');
  const { content = '', images = [] } = body as Record<string, unknown>;
  if (typeof content !== 'string' || content.includes('\0') || content.length > FEEDBACK_TEXT_LIMIT) {
    throw new ApiError(400, `反馈文字最多 ${FEEDBACK_TEXT_LIMIT} 个字符。`);
  }
  if (!Array.isArray(images) || images.length > FEEDBACK_IMAGE_LIMIT) {
    throw new ApiError(400, `最多上传 ${FEEDBACK_IMAGE_LIMIT} 张图片。`);
  }
  if (!content.trim() && !images.length) throw new ApiError(400, '请填写建议或上传图片。');
  return { content: content.trim(), images: images.map(parseImage) };
}

function feedbackQuery(query: Record<string, unknown>) {
  const { page = '1', status = 'all' } = query;
  if (typeof page !== 'string' || !/^[1-9]\d{0,7}$/.test(page)) throw new ApiError(400, '反馈页码无效。');
  if (status === 'all') return { page: Number(page), status: null };
  const filter = feedbackStatuses.find(value => value === status);
  if (!filter) throw new ApiError(400, '反馈状态无效。');
  return { page: Number(page), status: filter };
}

function feedbackId(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError(400, '反馈编号无效。');
  }
  return id;
}

// Mount after the website session and administrator checks in createApp.
export function registerFeedbackRoutes(app: express.Express, store?: FeedbackStore) {
  const feedback = () => {
    if (!store) throw new ApiError(503, '意见反馈暂时不可用，请稍后重试。');
    return store;
  };
  app.post('/api/feedback', express.json({ limit: '4mb' }), async (req, res) => {
    const { content, images } = parseFeedback(req.body);
    res.status(201).json(await feedback().createFeedback(res.locals.user.id, content, images));
  });
  app.get('/api/feedback', async (req, res) => {
    const { status, page } = feedbackQuery(req.query);
    res.json(await feedback().listFeedback(res.locals.user.id, status, page));
  });
  app.get('/api/feedback/:id/images/:position', async (req, res) => {
    const { id, position } = req.params;
    if (!/^[1-3]$/.test(position)) throw new ApiError(400, '图片编号无效。');
    const image = await feedback().getFeedbackImage(res.locals.user.id, feedbackId(id), Number(position));
    if (!image) throw new ApiError(404, '图片不存在。');
    res.type('image/jpeg').set('Cross-Origin-Resource-Policy', 'same-origin').send(image);
  });
  app.get('/api/admin/feedback', async (req, res) => {
    const { status, page } = feedbackQuery(req.query);
    res.json(await feedback().listFeedback(null, status, page));
  });
  app.post('/api/admin/feedback/:id/review', async (req, res) => {
    const decision = req.body?.decision;
    if (decision !== 'accepted' && decision !== 'rejected') throw new ApiError(400, '请选择采纳或拒绝。');
    const updated = await feedback().reviewFeedback(res.locals.user.id, feedbackId(req.params.id), decision);
    if (!updated) throw new ApiError(409, '这条反馈已审核或已不存在，请刷新列表。');
    res.json({ status: decision });
  });
}
