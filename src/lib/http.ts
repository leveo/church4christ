// Small HTTP helpers and response constants shared by routes and pages.
import { withBrazilianFields } from './oldPortugueseForms';

/** Base headers for responses that must not be cached or content-sniffed. Frozen:
 *  spread it to add headers, e.g. `{ ...SAFE_HEADERS, Allow: 'POST' }`. */
export const SAFE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
});

/** The posted form, or null when the body is not a readable one: wrong or missing content
 *  type, broken multipart. Pages use this so that a client mistake is not a 500. */
export async function readFormData(request: Request): Promise<FormData | null> {
  try {
    return withBrazilianFields(await request.formData());
  } catch {
    return null;
  }
}

/** The answer to such a body, where a page has nothing better to say. */
export function badForm(): Response {
  return new Response(null, { status: 400 });
}
