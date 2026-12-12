import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';

export const prerender = false;

// Serve ONLY content-addressed uploads. The same R2 bucket also holds nightly
// D1 dumps (backups/YYYY-MM-DD.sql) and other operational objects; this strict
// key pattern makes the route incapable of reaching anything outside uploads/,
// even via an encoded path-traversal key ("uploads/../backups/…") that survives
// URL normalization and arrives in params.key. Lowercase-only and the leading
// alphanumeric match exactly what uploadKey() ever emits.
const KEY_RE = /^uploads\/[a-z0-9][a-z0-9.-]*$/;

// Content types that render inline; anything else downloads as an opaque file
// (defense in depth: keys are staff-controlled, but never trust stored metadata).
// image/svg+xml is EXCLUDED — SVG can carry script — so it falls to attachment.
const SAFE_INLINE = /^(image\/(?!svg)|audio\/|video\/|application\/pdf$)/;

// This route sets its OWN long-lived cache-control: the middleware never adds a
// per-user no-store to /media/, because the key alone decides the bytes.
const CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * The object, or its metadata without a body when the browser's copy (If-None-Match) is
 * still current. R2 compares the ETags; a header it cannot parse is ignored rather than
 * failing the download.
 */
async function fetchObject(key: string, ifNoneMatch: string | null): Promise<R2ObjectBody | R2Object | null> {
  const bucket = (env as { MEDIA: R2Bucket }).MEDIA;
  if (ifNoneMatch) {
    try {
      return await bucket.get(key, { onlyIf: new Headers({ 'if-none-match': ifNoneMatch }) });
    } catch {
      /* fall through to an unconditional read */
    }
  }
  return bucket.get(key);
}

// The middleware gives this route no session, campus or database (isPublicMediaRead).
// If access to a file ever has to depend on who is asking, change that first.
export const GET: APIRoute = async ({ params, request }) => {
  const key = params.key ?? '';
  if (!KEY_RE.test(key)) return new Response('Not found', { status: 404 });
  const object = await fetchObject(key, request.headers.get('if-none-match'));
  if (!object) return new Response('Not found', { status: 404 });
  if (!('body' in object)) {
    return new Response(null, { status: 304, headers: { etag: object.httpEtag, 'cache-control': CACHE_CONTROL } });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  const contentType = headers.get('content-type') ?? '';
  if (!SAFE_INLINE.test(contentType)) {
    headers.set('content-type', 'application/octet-stream');
    headers.set('content-disposition', 'attachment');
  }
  headers.set('x-content-type-options', 'nosniff');
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', CACHE_CONTROL);
  return new Response(object.body, { headers });
};
