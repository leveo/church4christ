// Bounded, exact form parsing shared by the Learning staff routes.
import { LEARNING_LIMITS } from './learningModel';

const MAX_FORM_BYTES = 4_096;

/** One value per field, or null when the body is not a small, well-formed urlencoded form. */
export async function readLearningAdminForm(request: Request): Promise<ReadonlyMap<string, string> | null> {
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded' || request.body === null) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > MAX_FORM_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
  } catch { return null; }
  const entries = [...new URLSearchParams(text)];
  const fields = new Map(entries);
  return fields.size === entries.length ? fields : null;
}

/** True when the form has these fields and no others. */
export function hasExactFields(form: ReadonlyMap<string, string>, names: readonly string[]): boolean {
  return form.size === names.length && names.every((name) => form.has(name));
}

export function learningFormId(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/u.test(value)) return null;
  const id = Number(value);
  return id <= LEARNING_LIMITS.databaseInteger ? id : null;
}

/** A provider account id as this application stores it. */
export function learningFormExternalId(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '' || value !== value.trim() || value.length > 255) return null;
  return /[\u0000-\u001f\u007f]/u.test(value) ? null : value;
}

/** The page of the class list that staff are on; anything that is not a page number is the first page. */
export function learningCoursesPage(value: string | null | undefined): number {
  return typeof value === 'string' && /^[1-9]\d{0,3}$/u.test(value) ? Number(value) : 1;
}

export function learningCoursesPageHref(page: number): string {
  return `/admin/learning${page > 1 ? `?courses_page=${page}` : ''}#learning-sync`;
}
