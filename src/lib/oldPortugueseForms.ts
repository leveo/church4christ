// Until Portuguese was split, `pt` meant Brazilian in every form. A page that staff opened before
// that deployment and save after it still says so. Each kind of form tells its age, so the
// Brazilian text keeps its language whatever the site offers by now.

/** Editors with one field per language. They send every language, so a form with `<field>_pt`
 *  and without `<field>_pt-BR` comes from before the split. */
export function withBrazilianFields(fd: FormData): FormData {
  for (const key of new Set(fd.keys())) {
    if (!key.endsWith('_pt') || fd.has(`${key}-BR`)) continue;
    for (const value of fd.getAll(key)) fd.append(`${key}-BR`, value);
    fd.delete(key);
  }
  return fd;
}

/** What `locale.enabled_form` says on the settings page since the split; it was `1` before. */
export const SETTINGS_FORM_VERSION = '2';

/** The settings page: the languages on offer, the default, and the church's name per language. */
export function withBrazilianSettings(fd: FormData): FormData {
  if (fd.get('locale.enabled_form') !== '1') return fd;
  for (const key of ['locale.enabled', 'locale.default']) {
    const values = fd.getAll(key);
    fd.delete(key);
    for (const value of values) fd.append(key, value === 'pt' ? 'pt-BR' : value);
  }
  for (const key of ['site.name.pt', 'site.tagline.pt', 'site.service_times.pt']) {
    const value = fd.get(key);
    if (value === null) continue;
    fd.set(`${key}-BR`, value);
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
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key === 'pt' && !both ? 'pt-BR' : key, renameTexts(item)]));
}
