// Small HTTP response constants shared by routes and pages.

/** Base headers for responses that must not be cached or content-sniffed. Frozen:
 *  spread it to add headers, e.g. `{ ...SAFE_HEADERS, Allow: 'POST' }`. */
export const SAFE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
});
