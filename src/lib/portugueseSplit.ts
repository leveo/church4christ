// Migration D1 0061 / Postgres 0055 moved everything stored as `pt` to `pt-BR`, because the
// only Portuguese this site had shown was Brazilian. Between that migration and the
// deployment of this version, the previous version is still running: an open registration
// form or a saved profile can store `pt` once more, and a member who saves a profile there
// loses the choice of Portuguese. The migration leaves a marker when the site offered
// Portuguese, and the first request of this version puts all of that right, once.
//
// Page layouts and menus move only here, not in the migration: the previous version refuses a
// whole layout or menu that names a language it does not know, and would show empty pages.
import type { AppDb } from './appDb';
import type { DbBackend } from './dbProvider';
import { errorText } from './errorText';
import { LOCALE_DEFAULT_KEY, LOCALE_ENABLED_KEY, PORTUGUESE_SPLIT_KEY, clearLocaleSettingsCache, takePortugueseCatchUp } from './localeSettings';
import { getSettings } from './settings';

/** Tables whose rows name one language: [table, column]. */
export const LANGUAGE_COLUMNS = [
  ['people', 'lang'],
  ['newcomer_submissions', 'locale'],
  ['pledges', 'locale'],
  ['prayer_sheets', 'locale'],
  ['registrations', 'locale'],
  ['testimonies', 'locale'],
] as const;

/** Tables with one row per language: [table, the rest of the key, the texts]. */
export const TRANSLATION_TABLES = [
  ['announcement_i18n', ['announcement_id'], ['title']],
  ['custom_page_i18n', ['page_id'], ['title', 'body_md']],
  ['email_templates', ['template_key'], ['subject', 'body']],
  ['event_i18n', ['event_id'], ['title', 'blurb']],
  ['ministry_i18n', ['ministry_id'], ['name', 'intro']],
  ['mission_trip_i18n', ['trip_id'], ['title', 'location', 'summary', 'story_md', 'team_note']],
  ['newcomer_field_i18n', ['field_id'], ['label', 'help']],
  ['newcomer_field_option_i18n', ['field_id', 'value'], ['label']],
  ['newcomer_status_i18n', ['status_id'], ['label']],
  ['pledge_campaign_i18n', ['campaign_id'], ['title', 'intro_md']],
  ['position_i18n', ['position_id'], ['name']],
  ['reg_event_i18n', ['event_id'], ['title', 'description', 'notes']],
  ['reg_question_i18n', ['question_id'], ['label', 'help', 'placeholder', 'option_labels']],
  ['reg_ticket_type_i18n', ['ticket_type_id'], ['label', 'description']],
  ['service_type_i18n', ['service_type_id'], ['name']],
  ['team_i18n', ['team_id'], ['name']],
] as const;
/** Postgres only. */
export const SUPABASE_TRANSLATION_TABLES = [['fund_i18n', ['fund_id'], ['name', 'description']]] as const;

/** Rows that triggers keep unchanged once written. They keep `pt`, which
 *  `storedLocale` reads as Brazilian while the site does not offer European Portuguese. */
export const FIXED_LANGUAGE_TABLES = [
  'identity_giving_checkout_continuations',
  'identity_recovery_notification_outbox',
  'identity_registration_continuations',
] as const;

// Checked inside every statement, so a second Worker that runs this at the same time, or
// after the first one finished, changes nothing.
const PENDING = `EXISTS (SELECT 1 FROM settings m WHERE m.key = '${PORTUGUESE_SPLIT_KEY}' AND m.value = 'catch_up')`;

/** JSON texts with one key per language: [table, column, condition]. One that already has both
 *  languages stays as it is. */
export const LANGUAGE_DOCUMENTS = [
  ['settings', 'value', "key = 'nav.items'"],
  ['campus_settings', 'value', "key = 'nav.items'"],
  ['custom_pages', 'layout_json', 'layout_json IS NOT NULL'],
] as const;

/** The ids of the people whose language the migration changed, as a JSON list. */
const PEOPLE_KEY = 'locale.portuguese_people';

const SITE_KEYS = "'site.name.pt', 'site.tagline.pt', 'site.service_times.pt', 'giving.statement_note.pt', 'giving.statement_no_goods.pt'";

/** Move page layouts, menus, and rows stored as `pt` since the migration. Call with the unscoped database: it covers
 *  every campus. */
export async function finishPortugueseSplit(db: AppDb, backend: DbBackend): Promise<void> {
  const rows = await getSettings(db, [PORTUGUESE_SPLIT_KEY, LOCALE_ENABLED_KEY]);
  if (rows[PORTUGUESE_SPLIT_KEY] !== 'catch_up') return;
  const translations = backend === 'supabase'
    ? [...TRANSLATION_TABLES, ...SUPABASE_TRANSLATION_TABLES]
    : TRANSLATION_TABLES;
  const offered = (code: string) => (rows[LOCALE_ENABLED_KEY] ?? '').includes(`"${code}"`);
  // Both are on offer: a `pt` row can be a European one. Leave them.
  const european = offered('pt') && offered('pt-BR');
  // The migration took `pt` off the list, so the previous version has put it back: that is Brazilian.
  const turnedOnAgain = offered('pt') && !offered('pt-BR');
  const ids = `(SELECT value FROM settings WHERE key = '${PEOPLE_KEY}')`;
  const people = backend === 'supabase'
    ? `SELECT CAST(j.value AS INTEGER) FROM jsonb_array_elements_text(CAST(${ids} AS jsonb)) AS j(value)`
    : `SELECT j.value FROM json_each(${ids}) j`;
  const sibling = (table: string, keys: readonly string[], alias: string, locale: string) =>
    `FROM ${table} ${alias} WHERE ${keys.map((key) => `${alias}.${key} = ${table}.${key}`).join(' AND ')} AND ${alias}.locale = '${locale}'`;
  // The text of the row `n`, or NULL to keep the stored one. Option labels are one JSON object, joined by option.
  const typed = (table: string, text: string) => {
    if (text !== 'option_labels') return `NULLIF(n.${text}, '')`;
    const before = `COALESCE(NULLIF(${table}.${text}, ''), '{}')`;
    return backend === 'supabase'
      ? `CAST(CAST(${before} AS jsonb) || CAST(NULLIF(n.${text}, '') AS jsonb) AS text)`
      : `json_patch(${before}, NULLIF(n.${text}, ''))`;
  };
  await db.batch([
    db.prepare(`UPDATE people SET lang = 'pt-BR' WHERE lang IS NULL AND id IN (${people}) AND ${PENDING}`),
    db.prepare(`DELETE FROM settings WHERE key = '${PEOPLE_KEY}' AND ${PENDING}`),
    ...(turnedOnAgain ? [
      db.prepare(`UPDATE settings SET value = replace(value, '"pt"', '"pt-BR"') WHERE key = '${LOCALE_ENABLED_KEY}' AND ${PENDING}`),
      db.prepare(`UPDATE settings SET value = 'pt-BR' WHERE key = '${LOCALE_DEFAULT_KEY}' AND value = 'pt' AND ${PENDING}`),
      // What was typed there is newer than what the migration moved. An empty field was never filled in.
      db.prepare(`INSERT INTO settings (key, value) SELECT key || '-BR', value FROM settings WHERE key IN (${SITE_KEYS}) AND value <> '' AND ${PENDING}
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`),
      db.prepare(`DELETE FROM settings WHERE key IN (${SITE_KEYS}) AND ${PENDING}`),
      db.prepare(`INSERT INTO campus_settings (campus_id, key, value) SELECT campus_id, key || '-BR', value FROM campus_settings WHERE key IN (${SITE_KEYS}) AND value <> '' AND ${PENDING}
        ON CONFLICT (campus_id, key) DO UPDATE SET value = excluded.value`),
      db.prepare(`DELETE FROM campus_settings WHERE key IN (${SITE_KEYS}) AND ${PENDING}`),
      // The previous version showed a moved translation as an empty field and stored a row beside it: the
      // texts that were typed there replace the moved ones, and the empty ones do not.
      ...translations.flatMap(([table, keys, texts]) => [
        db.prepare(`UPDATE ${table} SET ${texts.map((text) => `${text} = COALESCE((SELECT ${typed(table, text)} ${sibling(table, keys, 'n', 'pt')}), ${text})`).join(', ')}
          WHERE locale = 'pt-BR' AND EXISTS (SELECT 1 ${sibling(table, keys, 'n', 'pt')}) AND ${PENDING}`),
        db.prepare(`DELETE FROM ${table} WHERE locale = 'pt' AND EXISTS (SELECT 1 ${sibling(table, keys, 'b', 'pt-BR')}) AND ${PENDING}`),
      ]),
    ] : []),
    ...(european ? [] : [
      ...LANGUAGE_COLUMNS.map(([table, column]) =>
        db.prepare(`UPDATE ${table} SET ${column} = 'pt-BR' WHERE ${column} = 'pt' AND ${PENDING}`)),
      ...translations.map(([table, keys]) =>
        db.prepare(`UPDATE ${table} SET locale = 'pt-BR' WHERE locale = 'pt'
          AND NOT EXISTS (SELECT 1 ${sibling(table, keys, 'b', 'pt-BR')})
          AND ${PENDING}`)),
      ...LANGUAGE_DOCUMENTS.map(([table, column, condition]) =>
        db.prepare(`UPDATE ${table} SET ${column} = replace(${column}, '"pt":', '"pt-BR":')
          WHERE ${condition} AND replace(${column}, '"pt":', '') <> ${column}
            AND replace(${column}, '"pt-BR":', '') = ${column} AND ${PENDING}`)),
    ]),
    db.prepare(`UPDATE settings SET value = 'done' WHERE key = '${PORTUGUESE_SPLIT_KEY}'`),
  ]);
}

/** The middleware's call, which does nothing unless the last read of the language settings
 *  found the marker. A failure is tried again after the next read, within about a minute.
 *  True when the language settings may have changed and have to be read again. */
export async function settlePortugueseSplit(db: AppDb, backend: DbBackend): Promise<boolean> {
  if (!takePortugueseCatchUp()) return false;
  try {
    await finishPortugueseSplit(db, backend);
    clearLocaleSettingsCache();
    return true;
  } catch (error) {
    console.error('portuguese split catch-up failed', errorText(error));
    return false;
  }
}
