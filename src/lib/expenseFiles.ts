// Receipts and other files of an expense request. They sit under expense-files/ in the media bucket, which the
// public /media route cannot reach, and are read only through a route that checks who is asking.
import type { AppDb } from './appDb';
import type { GroupFileBucket } from './groupFiles';
import type { ExpenseFile, ExpenseRequest } from './expenseDb';

export const MAX_EXPENSE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_EXPENSE_FILES = 10;
export const EXPENSE_FILE_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0) => signature.every((b, i) => bytes[at + i] === b);

/** The type a file really is, by its first bytes. A phone or a browser may name it wrongly; nothing else is accepted. */
export function sniffReceipt(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

export type FileProblem = 'expenses.err.fileType' | 'expenses.err.fileSize' | 'expenses.err.fileCount' | 'expenses.err.changed';

/** Store the chosen files, all or none. An empty file input posts one nameless empty file, which is skipped. */
export async function saveExpenseFiles(
  db: AppDb,
  bucket: GroupFileBucket,
  request: Pick<ExpenseRequest, 'id' | 'campus_id' | 'status'>,
  uploadedBy: number,
  uploads: readonly unknown[],
  internal: boolean,
): Promise<{ ok: true; count: number } | { ok: false; error: FileProblem }> {
  const files = uploads.filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length === 0) return { ok: true, count: 0 };
  if (files.some((f) => f.size > MAX_EXPENSE_FILE_BYTES)) return { ok: false, error: 'expenses.err.fileSize' };
  const kept = await db.prepare('SELECT COUNT(*) AS n FROM expense_files WHERE request_id = ?1 AND internal = ?2').bind(request.id, internal ? 1 : 0).first<{ n: number }>();
  if ((kept?.n ?? 0) + files.length > MAX_EXPENSE_FILES) return { ok: false, error: 'expenses.err.fileCount' };
  const ready: { key: string; bytes: ArrayBuffer; type: string; name: string }[] = [];
  for (const file of files) {
    const bytes = await file.arrayBuffer();
    const type = sniffReceipt(new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength)));
    if (!type) return { ok: false, error: 'expenses.err.fileType' };
    ready.push({ key: `expense-files/${request.id}/${crypto.randomUUID()}`, bytes, type, name: file.name.slice(0, 200) || 'receipt' });
  }
  const discard = () => Promise.allSettled(ready.map((f) => bucket.delete(f.key)));
  try {
    for (const f of ready) await bucket.put(f.key, f.bytes, { httpMetadata: { contentType: f.type } });
    // The status is checked again here: a receipt never lands on a request that was submitted in the meantime.
    const written = await db.batch(ready.map((f) =>
      db.prepare(`INSERT INTO expense_files (campus_id, request_id, internal, file_name, r2_key, content_type, size_bytes, uploaded_by)
                  SELECT g.campus_id, g.id, CAST(?1 AS INTEGER), CAST(?2 AS TEXT), CAST(?3 AS TEXT), CAST(?4 AS TEXT), CAST(?5 AS INTEGER), CAST(?6 AS INTEGER)
                  FROM expense_requests g WHERE g.id = ?7 AND g.status = ?8`)
        .bind(internal ? 1 : 0, f.name, f.key, f.type, f.bytes.byteLength, uploadedBy, request.id, request.status)));
    if (written.some((r) => (r.meta.changes ?? 0) !== 1)) {
      await db.batch(ready.map((f) => db.prepare('DELETE FROM expense_files WHERE r2_key = ?1').bind(f.key)));
      await discard();
      return { ok: false, error: 'expenses.err.changed' };
    }
  } catch (error) {
    await discard();
    throw error;
  }
  return { ok: true, count: ready.length };
}

export async function removeExpenseFile(db: AppDb, bucket: GroupFileBucket, file: Pick<ExpenseFile, 'id' | 'r2_key'>): Promise<void> {
  await db.prepare('DELETE FROM expense_files WHERE id = ?1').bind(file.id).run();
  await deleteStoredFiles(bucket, [file.r2_key]);
}

/** Best effort: a file left in storage is unreachable without its row. */
export async function deleteStoredFiles(bucket: GroupFileBucket, keys: readonly string[]): Promise<void> {
  for (const result of await Promise.allSettled(keys.map((key) => bucket.delete(key)))) {
    if (result.status === 'rejected') console.error('expense file delete failed', result.reason);
  }
}
