// Telling people who moved up from the waitlist because a payment was never made. Apart from regNotify.ts, so that the payment code
// loads the mail runtime only when somebody moved up. Never throws: the daily sweep tells those who were missed.
import type { AppDb } from './appDb';

export async function mailPromoted(env: unknown, db: AppDb, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const { notifyAfterRelease } = await import('./regNotify');
    await notifyAfterRelease(env as never, db, { promoted: ids });
  } catch { /* see above */ }
}
