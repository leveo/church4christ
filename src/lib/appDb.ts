// The structural database seam both backends satisfy. It is deliberately shaped
// like Cloudflare's D1 binding (prepare/bind/first/all/run/batch), because the
// existing D1 `DB` binding is the baseline every data-access module already codes
// against — so D1 satisfies `AppDb` as-is, with zero adapter. A second backend
// (a Postgres adapter over postgres.js, added in a later task) implements the same
// interface, letting every `db.ts`-style module take an `AppDb` and run unchanged
// against either engine. Keeping the seam D1-shaped means the migration is
// additive: nothing that already speaks to a `D1Database` has to change.
import type { DbBackend } from './dbProvider';

export interface AppDbMeta { changes: number; last_row_id?: number; [k: string]: unknown }
export interface AppDbResult<T = unknown> { results: T[]; meta: AppDbMeta; success?: boolean }
export interface AppStatement {
  /**
   * Set by the Postgres adapter; absent on D1. It lets a module that only receives a
   * statement or database pick the few expressions the two engines spell differently
   * (JSON expansion), without a backend argument on every caller.
   */
  readonly dialect?: 'postgres';
  bind(...values: unknown[]): AppStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<AppDbResult<T>>;
  run<T = unknown>(): Promise<AppDbResult<T>>;
}
export interface AppDb {
  readonly supportsRowLocks?: boolean;
  prepare(sql: string): AppStatement;
  batch<T = unknown>(statements: AppStatement[]): Promise<AppDbResult<T>[]>;
  /** Optional stronger read seam. D1's transactional batch is the fallback. */
  snapshotBatch?<T = unknown>(statements: AppStatement[]): Promise<AppDbResult<T>[]>;
}

export function assertRowLockSupport(db: AppDb, backend: DbBackend): void {
  if (backend === 'supabase' && db.supportsRowLocks !== true) {
    throw new Error('row_locks_unavailable');
  }
}

export type SnapshotBackend = DbBackend;

export function assertSnapshotBatchSupport(db: AppDb, backend: SnapshotBackend): void {
  if (backend === 'supabase' && typeof db.snapshotBatch !== 'function') {
    throw new Error('export_snapshot_unavailable');
  }
}

export function readSnapshotBatch<T = unknown>(
  db: AppDb,
  backend: SnapshotBackend,
  statements: AppStatement[],
): Promise<AppDbResult<T>[]> {
  assertSnapshotBatchSupport(db, backend);
  return db.snapshotBatch
    ? db.snapshotBatch<T>(statements)
    : db.batch<T>(statements);
}

// Compile-time proof that the real D1 binding satisfies AppDb — if a future
// D1 type bump breaks structural compatibility, `astro check` fails here.
type _AssertD1IsAppDb = D1Database extends AppDb ? true : never;
const _d1IsAppDb: _AssertD1IsAppDb = true;
void _d1IsAppDb;
