import { describe, expect, it } from 'vitest';
import { formatLearningDateTime, hasOlderLearningStatus } from '../src/lib/learningLearnerUi';

describe('Learning learner UI formatting', () => {
  it('renders provider timestamps in the church timezone with an honest zone label', () => {
    const rendered = formatLearningDateTime('2026-08-17T12:00:00.000Z', 'en');
    expect(rendered).toContain('7:00 AM');
    expect(rendered).toMatch(/(?:CDT|GMT-5)/u);
    expect(rendered).not.toContain('12:00 PM');
  });

  it('knows when a status was not read by the last synchronization', () => {
    const course = (lastSyncedAt: string | null, ...read: (string | null)[]) => ({
      lastSyncedAt, activities: read.map((syncedAt) => ({ submission: syncedAt && { syncedAt } })),
    }) as unknown as Parameters<typeof hasOlderLearningStatus>[0];
    const [old, last] = ['2026-08-17T12:00:00.000Z', '2026-08-17T13:00:00.000Z'];
    expect(hasOlderLearningStatus(course(last, last, null))).toBe(false);
    expect(hasOlderLearningStatus(course(last, last, old))).toBe(true);
    expect(hasOlderLearningStatus(course(null, old))).toBe(false);
    expect(hasOlderLearningStatus(course(last))).toBe(false);
  });
});
