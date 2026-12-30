// The children's check-in kiosk token: a single unguessable value stored in
// the flat settings table (see settings.ts) that gates the public /kiosk/<token>
// pages (T5). No session is required there — the token itself is the gate, so
// regenerating it is how admin revokes a previously shared kiosk link.
import type { AppDb } from './appDb';
import { getSetting, setSetting } from './settings';

export const KIOSK_TOKEN_KEY = 'children.kiosk_token';

/** 32 lowercase hex characters (16 CSPRNG bytes) — unguessable, URL-safe. */
function generateToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The current kiosk token, or '' if none has been generated yet. */
export async function getKioskToken(db: AppDb): Promise<string> {
  return getSetting(db, KIOSK_TOKEN_KEY);
}

/** The current kiosk token, generating and persisting one on first call. */
export async function ensureKioskToken(db: AppDb): Promise<string> {
  const existing = await getKioskToken(db);
  if (existing) return existing;
  const token = generateToken();
  await setSetting(db, KIOSK_TOKEN_KEY, token);
  return token;
}

/** Replace the kiosk token with a fresh one, invalidating the previous link. */
export async function regenerateKioskToken(db: AppDb): Promise<string> {
  const token = generateToken();
  await setSetting(db, KIOSK_TOKEN_KEY, token);
  return token;
}

// Use the existing admin campus switcher. Its return path contains no
// kiosk token and opens the kiosk belonging to the selected campus.
export function kioskCampusChoice(message: string): Response {
  const text = message.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
     <p><a href="/admin/children?tab=kiosk&amp;open=1#workspace-campus">${text}</a></p>`,
    { status: 409, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

/** Keep driver messages and row details out of the response and logs. */
export function kioskFailure(error: unknown, message: string): Response {
  const code = (error as { code?: unknown } | null)?.code;
  console.error(typeof code === 'string' && ['23505', '23503', '23502', '40001', '40P01', 'SQLITE_BUSY', 'SQLITE_CONSTRAINT', 'D1_ERROR'].includes(code)
    ? code : 'database_error');
  return new Response(message, {
    status: 500,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
