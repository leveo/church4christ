import { CHURCH_TZ } from './dates';
import { localeMeta, pickByLocale, type Locale } from './locales';
import type { LearningLearnerCourseView } from './learningLearnerDb';
import { YOUTUBE_EMBED_ORIGIN } from './learningProviderUrls';

export const LEARNING_LEARNER_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  `frame-src ${YOUTUBE_EMBED_ORIGIN}`,
  "connect-src 'self'",
  "media-src 'none'",
].join('; ');

export function applyLearningLearnerResponseHeaders(headers: Headers): void {
  headers.set('cache-control', 'no-store');
  headers.set('content-security-policy', LEARNING_LEARNER_CONTENT_SECURITY_POLICY);
}

export function formatLearningDateTime(timestamp: string, locale: Locale): string {
  return new Intl.DateTimeFormat(localeMeta(locale).intl, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: CHURCH_TZ,
    timeZoneName: 'short',
  }).format(new Date(timestamp));
}

/** True when a status was not read by the last synchronization, for example in a class read in several parts. */
export function hasOlderLearningStatus(course: Pick<LearningLearnerCourseView, 'lastSyncedAt' | 'activities'>): boolean {
  const { lastSyncedAt } = course;
  return lastSyncedAt !== null && course.activities.some(({ submission }) => (
    submission !== null && Date.parse(submission.syncedAt) < Date.parse(lastSyncedAt)));
}

export function formatLearningFileSize(bytes: number | null, locale: Locale): string {
  if (bytes === null) return pickByLocale({ en: 'Size unavailable', zh: '大小未知' }, locale);
  return new Intl.NumberFormat(localeMeta(locale).intl, {
    style: 'unit',
    unit: bytes >= 1_048_576 ? 'megabyte' : 'kilobyte',
    unitDisplay: 'short',
    maximumFractionDigits: 1,
  }).format(bytes >= 1_048_576 ? bytes / 1_048_576 : bytes / 1_024);
}
