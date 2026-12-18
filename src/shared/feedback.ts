export const FEEDBACK_TEXT_LIMIT = 1000;
export const FEEDBACK_IMAGE_LIMIT = 3;
export const FEEDBACK_IMAGE_BYTES = 900 * 1024;
export const FEEDBACK_IMAGE_PREFIX = 'data:image/jpeg;base64,';
export const feedbackStatuses = ['pending', 'accepted', 'rejected'] as const;
export type FeedbackStatus = typeof feedbackStatuses[number];
export type FeedbackDecision = Exclude<FeedbackStatus, 'pending'>;

export interface FeedbackItem {
  id: string;
  username: string;
  content: string;
  imageCount: number;
  status: FeedbackStatus;
  createdAt: string;
  reviewedAt: string | null;
}

export interface FeedbackPage {
  items: FeedbackItem[];
  hasMore: boolean;
}
