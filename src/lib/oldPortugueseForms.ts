// Until Portuguese was split, `pt` meant Brazilian in every form. A page that staff opened before
// that deployment and save after it still says so. Each kind of form tells its age, so the
// Brazilian text keeps its language whatever the site offers by now.
//
// A page opened between the migration and the deployment could not show the moved texts, so its
// Portuguese fields are empty. An empty field of an old page is therefore left out: what is
// stored stays. To clear a text, the page has to be opened again.
import type { LocaleSettings } from './localeSettings';

/** Editors with one field per language. They send every language, so a form with `<field>_pt`
 *  and without `<field>_pt-BR` comes from before the split. */
export function withBrazilianFields(fd: FormData): FormData {
  for (const key of new Set(fd.keys())) {
    if (!key.endsWith('_pt') || fd.has(`${key}-BR`)) continue;
    for (const value of fd.getAll(key)) if (value !== '') fd.append(`${key}-BR`, value);
    fd.delete(key);
  }
  return fd;
}

/** For editors that save or show again all texts of a language together: a Brazilian field that an old
 *  page left out gets its stored text. The pages of today send every field, so nothing changes there. */
export function keepStoredBrazilian(fd: FormData, stored: Record<string, string | null | undefined>): void {
  for (const [field, text] of Object.entries(stored)) {
    if (text && !fd.has(`${field}_pt-BR`)) fd.set(`${field}_pt-BR`, text);
  }
}

/** What `locale.enabled_form` says on the settings page since the split; it was `1` before. */
export const SETTINGS_FORM_VERSION = '2';

/** The settings page: the languages on offer, the default, and the church's name per language. One that
 *  offers no Portuguese may not have known Brazilian, so it does not turn that off. */
export function withBrazilianSettings(fd: FormData, current: LocaleSettings): FormData {
  if (fd.get('locale.enabled_form') !== '1') return fd;
  if (!fd.getAll('locale.enabled').includes('pt') && current.enabled.includes('pt-BR')) {
    fd.append('locale.enabled', 'pt-BR');
    if (current.default === 'pt-BR') fd.set('locale.default', 'pt-BR');
  }
  for (const key of ['locale.enabled', 'locale.default']) {
    const values = fd.getAll(key);
    fd.delete(key);
    for (const value of values) fd.append(key, value === 'pt' ? 'pt-BR' : value);
  }
  for (const key of ['site.name.pt', 'site.tagline.pt', 'site.service_times.pt']) {
    const value = fd.get(key);
    if (value === null) continue;
    if (value !== '') fd.set(`${key}-BR`, value);
    fd.delete(key);
  }
  return fd;
}

/** Sent along by the page builder and the registration form builder since the split. */
export const SPLIT_PORTUGUESE = { splitPortuguese: true } as const;

/** What one of those two builders sent, with texts such as `{ en: "…", pt: "…" }` at any depth. */
export function withBrazilianTexts(body: unknown): unknown {
  return typeof body === 'object' && body !== null && !('splitPortuguese' in body) ? renameTexts(body) : body;
}

function renameTexts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renameTexts);
  if (typeof value !== 'object' || value === null) return value;
  const both = 'pt-BR' in value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => both || key !== 'pt' || (item !== '' && item !== null)).map(([key, item]) => [key === 'pt' && !both ? 'pt-BR' : key, renameTexts(item)]));
}
