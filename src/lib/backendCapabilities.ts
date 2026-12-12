// What each database backend can offer. Code that turns a feature on or off by backend asks here.
// SQL dialect differences stay next to their SQL, and module availability stays in the capability
// catalog (`requiresBackend`, applied by filterByBackend in modules.ts).
import type { DbBackend } from './dbProvider';

/**
 * Can this installation take payments? Stripe and the payment tables exist only on Postgres, so this
 * decides priced registration, refunds, the Giving and payment-operations grants, finance operations,
 * and the Stripe and giving-statement cron work.
 */
export function canTakePayments(backend: DbBackend): boolean {
  return backend === 'supabase';
}

/** Does the nightly job write its own SQL backup? The export reads D1; Supabase operators arrange their own. */
export function hasBuiltInBackup(backend: DbBackend): boolean {
  return backend === 'd1';
}
