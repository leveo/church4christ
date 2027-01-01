// One upgrade suite for migration D1 0061 / Postgres 0055, run on both databases: a church on
// the previous version that offered Portuguese, with text stored as `pt` in every place that
// names a language. Names and texts are made up.
import { beforeAll, expect, it } from 'vitest';
import {
  FIXED_LANGUAGE_TABLES,
  LANGUAGE_COLUMNS,
  SUPABASE_TRANSLATION_TABLES,
  TRANSLATION_TABLES,
  finishPortugueseSplit,
} from '../../src/lib/portugueseSplit';

import type { AppDb } from '../../src/lib/appDb';

type Row = Record<string, unknown>;

export interface SplitDb {
  backend: 'd1' | 'supabase';
  /** Runs one or more statements. */
  exec(sql: string): Promise<void>;
  /** Runs statements without foreign key checks. */
  seed(sql: string): Promise<void>;
  rows(sql: string): Promise<Row[]>;
  /** Column names of a table, in order. */
  columns(table: string): Promise<string[]>;
  /** Every table.column with a foreign key to supported_locales. */
  languageColumns(): Promise<string[]>;
  /** Runs the split migration file, in one transaction like the real runners. */
  migrate(): Promise<void>;
}

/** What the first request of the new version does after the migration. */
async function catchUp(db: SplitDb) {
  const prepare = (sql: string) => ({
    sql,
    bind: (...values: string[]) => prepare(sql.replace(/\?/g, () => `'${values.shift()}'`)),
    all: async () => ({ results: await db.rows(sql) }),
  });
  await finishPortugueseSplit({
    prepare,
    batch: (list: { sql: string }[]) => db.exec(list.map((s) => `${s.sql};`).join('\n')),
  } as unknown as AppDb, db.backend);
}

const LAYOUT = { type: 'doc', blocks: [{ type: 'heading', text: { en: 'Welcome', pt: 'Bem-vindo à unidade' } }] };
const json = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
const uuid = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sitePairs = (list: Row[]) => Object.fromEntries(list.map((r) => [String(r.key), String(r.value)]));

/** Adds the Portuguese of the old version to a seeded database. */
async function addPortuguese(db: SplitDb) {
  await db.seed(`
    INSERT INTO newcomer_fields (id, key, type, required, active, sort, fixed) VALUES (900, 'how_found', 'select', 0, 1, 99, 0);
    INSERT INTO newcomer_field_options (field_id, value, sort) VALUES (900, 'friend', 1);
    INSERT INTO newcomer_field_option_i18n (field_id, value, locale, label) VALUES (900, 'friend', 'en', 'A friend');
    INSERT INTO reg_ticket_types (id, event_id) SELECT 900, MIN(id) FROM reg_events;
    INSERT INTO reg_ticket_type_i18n (ticket_type_id, locale, label) VALUES (900, 'en', 'Adult');
    INSERT INTO campuses (id, slug, name) VALUES (7, 'norte', 'Norte');
  `);
  const tables = [...TRANSLATION_TABLES, ...(db.backend === 'supabase' ? SUPABASE_TRANSLATION_TABLES : [])];
  for (const [table] of tables) {
    const columns = await db.columns(table);
    await db.exec(`INSERT INTO ${table} (${columns.join(', ')})
      SELECT ${columns.map((c) => (c === 'locale' ? "'pt'" : c)).join(', ')} FROM ${table} WHERE locale = 'en'`);
  }
  for (const [table, column] of LANGUAGE_COLUMNS) {
    await db.exec(`UPDATE ${table} SET ${column} = 'pt' WHERE id = (SELECT MIN(id) FROM ${table})`);
  }
  await db.seed(`
    INSERT INTO contact_points (id, kind, normalized_value, display_value) VALUES (900, 'email', 'ana@example.test', 'ana@example.test');
    INSERT INTO identity_recovery_cases (id, person_id, contact_point_id, requester_bucket_hash, expires_at)
      VALUES (900, 1, 900, '${'a'.repeat(32)}', '2099-01-01 00:00:00');
    INSERT INTO identity_recovery_notification_outbox (id, case_id, category, contact_point_id, recipient_hash, locale)
      VALUES (900, 900, 'request_old_contact', 900, '${'b'.repeat(64)}', 'pt');
    INSERT INTO identity_giving_checkout_continuations (intent_id, fund_id, amount_cents, currency, locale, checkout_request_id)
      VALUES ('${uuid(1)}', 1, 5000, 'usd', 'pt', '${uuid(2)}');
    INSERT INTO identity_registration_continuations (intent_id, event_id, amount_cents, currency, locale, answers_json, question_digest)
      VALUES ('${uuid(3)}', 1, 0, 'usd', 'pt', '[]', '${'c'.repeat(64)}');
  `);
  const upsert = (key: string, value: string) =>
    `DELETE FROM settings WHERE key = '${key}'; INSERT INTO settings (key, value) VALUES ('${key}', ${value});`;
  await db.exec([
    upsert('locale.enabled', `'["en","pt","es"]'`),
    upsert('locale.default', `'pt'`),
    upsert('site.name.pt', `'Igreja da Graça'`),
    upsert('site.tagline.pt', `'Vida em comunhão'`),
    upsert('site.service_times.pt', `'Domingos, 10h'`),
    upsert('giving.statement_note.pt', `'Obrigado por contribuir.'`),
    upsert('giving.statement_no_goods.pt', `'Nenhum bem foi entregue.'`),
    upsert('nav.items', json([{ type: 'link', url: '/pt/visit', labels: { en: 'Visit', pt: 'Visite' } }])),
  ].join('\n'));
  await db.exec(`
    INSERT INTO campus_settings (campus_id, key, value) VALUES
      (7, 'site.name.pt', 'Igreja da Graça Norte'),
      (7, 'nav.items', ${json([{ type: 'link', url: '/give', labels: { pt: 'Contribuir' } }])});
    INSERT INTO custom_pages (id, slug, published, format, layout_json) VALUES ('split-page', 'sobre', 1, 'builder', ${json(LAYOUT)});
    INSERT INTO revisions (id, entity, entity_id, snapshot_json, edited_by) VALUES
      (901, 'announcement', 1, ${json({ titles: { en: 'Picnic', pt: 'Piquenique' } })}, 'Ana Souza'),
      (902, 'custom_page', 1, ${json({ v: 2, extra: { pt: { title: 'Sobre', body_md: 'Texto' } }, layout_json: JSON.stringify(LAYOUT) })}, 'Ana Souza'),
      (903, 'prayer_sheet', 1, ${json({ locale: 'pt', sections: [{ heading: 'pt', items: ['pt'] }] })}, 'Ana Souza'),
      (904, 'announcement', 2, ${json({ titles: { en: 'Choir' } })}, 'Ana Souza');
    INSERT INTO people_import_mappings (id, name, name_key, expected_headers_json, field_mappings_json, constants_json, enum_translations_json, created_by_person_id)
      VALUES (90, 'Planilha', 'planilha', '["idioma"]', '{"language":"idioma"}', '{"language":"pt"}', '{"language":{"pt":"pt","inglês":"en"}}', 1);
  `);
}

/** Everything that can hold a language, as text: to prove that a statement changed nothing. */
async function everything(db: SplitDb): Promise<string> {
  const tables = [
    ...LANGUAGE_COLUMNS.map(([t]) => t), ...TRANSLATION_TABLES.map(([t]) => t), ...FIXED_LANGUAGE_TABLES,
    ...(db.backend === 'supabase' ? SUPABASE_TRANSLATION_TABLES.map(([t]) => t) : []),
    'settings', 'campus_settings', 'custom_pages', 'revisions', 'people_import_mappings', 'supported_locales',
  ];
  const out: string[] = [];
  for (const table of tables) out.push(...(await db.rows(`SELECT * FROM ${table}`)).map((r) => `${table} ${JSON.stringify(r)}`));
  return out.sort().join('\n');
}

const count = async (db: SplitDb, table: string, column: string, code: string) =>
  Number((await db.rows(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = '${code}'`))[0].n);
const settings = async (db: SplitDb) => sitePairs(await db.rows('SELECT key, value FROM settings'));

/** `seeded`: the demo data on the schema just before the migration. `empty`: that schema alone. */
export function portugueseSplitSuite(open: { seeded(): Promise<SplitDb>; empty(): Promise<SplitDb> }) {
  let db: SplitDb;
  let translations: readonly (readonly [string, readonly string[], readonly string[]])[];
  const before: Record<string, number> = {};

  beforeAll(async () => {
    db = await open.seeded();
    translations = [...TRANSLATION_TABLES, ...(db.backend === 'supabase' ? SUPABASE_TRANSLATION_TABLES : [])];
    await addPortuguese(db);
    for (const [table] of translations) before[table] = await count(db, table, 'locale', 'pt');
    await db.migrate();
  });

  it('knows every column that names a language', async () => {
    expect((await db.languageColumns()).sort()).toEqual([
      ...LANGUAGE_COLUMNS.map(([t, c]) => `${t}.${c}`),
      ...translations.map(([t]) => `${t}.locale`),
      ...FIXED_LANGUAGE_TABLES.map((t) => `${t}.locale`),
    ].sort());
  });

  it('moves every Portuguese row to pt-BR', async () => {
    for (const [table, column] of LANGUAGE_COLUMNS) {
      expect(await count(db, table, column, 'pt'), table).toBe(0);
      expect(await count(db, table, column, 'pt-BR'), table).toBe(1);
    }
    for (const [table] of translations) {
      expect(before[table], table).toBeGreaterThan(0);
      expect(await count(db, table, 'locale', 'pt'), table).toBe(0);
      expect(await count(db, table, 'locale', 'pt-BR'), table).toBe(before[table]);
    }
  });

  it('leaves the rows that may not change, and does not fail on them', async () => {
    for (const table of FIXED_LANGUAGE_TABLES) expect(await count(db, table, 'locale', 'pt'), table).toBe(1);
  });

  it('leaves menus and page layouts as the previous version can read them, until the first request of the new one', async () => {
    expect(JSON.parse((await settings(db))['nav.items'])[0].labels).toEqual({ en: 'Visit', pt: 'Visite' });
    expect(JSON.parse(String((await db.rows("SELECT layout_json FROM custom_pages WHERE id = 'split-page'"))[0].layout_json))).toEqual(LAYOUT);
    expect((await settings(db))['locale.portuguese_split']).toBe('catch_up');
    await catchUp(db);
  });

  it('moves the language settings, the site identity and the menu labels', async () => {
    const s = await settings(db);
    expect(JSON.parse(s['locale.enabled'])).toEqual(['en', 'pt-BR', 'es']);
    expect(s['locale.default']).toBe('pt-BR');
    expect(s['site.name.pt-BR']).toBe('Igreja da Graça');
    expect(s['site.tagline.pt-BR']).toBe('Vida em comunhão');
    expect(s['site.service_times.pt-BR']).toBe('Domingos, 10h');
    expect(s['giving.statement_note.pt-BR']).toBe('Obrigado por contribuir.');
    expect(s['giving.statement_no_goods.pt-BR']).toBe('Nenhum bem foi entregue.');
    expect(Object.keys(s).filter((key) => key.endsWith('.pt'))).toEqual([]);
    expect(JSON.parse(s['nav.items'])).toEqual([{ type: 'link', url: '/pt/visit', labels: { en: 'Visit', 'pt-BR': 'Visite' } }]);
    expect(s['locale.portuguese_split']).toBe('done');
    const campus = sitePairs(await db.rows('SELECT key, value FROM campus_settings WHERE campus_id = 7'));
    expect(campus['site.name.pt-BR']).toBe('Igreja da Graça Norte');
    expect(JSON.parse(campus['nav.items'])[0].labels).toEqual({ 'pt-BR': 'Contribuir' });
  });

  it('moves page layouts, earlier versions and import mappings, and only the language codes in them', async () => {
    const layout = { ...LAYOUT, blocks: [{ type: 'heading', text: { en: 'Welcome', 'pt-BR': 'Bem-vindo à unidade' } }] };
    expect(JSON.parse(String((await db.rows("SELECT layout_json FROM custom_pages WHERE id = 'split-page'"))[0].layout_json))).toEqual(layout);
    const snapshots = (await db.rows('SELECT snapshot_json FROM revisions WHERE id BETWEEN 901 AND 904 ORDER BY id'))
      .map((r) => JSON.parse(String(r.snapshot_json)));
    expect(snapshots[0]).toEqual({ titles: { en: 'Picnic', 'pt-BR': 'Piquenique' } });
    expect(Object.keys(snapshots[1].extra)).toEqual(['pt-BR']);
    expect(JSON.parse(snapshots[1].layout_json)).toEqual(layout);
    expect(snapshots[2]).toEqual({ locale: 'pt-BR', sections: [{ heading: 'pt', items: ['pt'] }] });
    expect(snapshots[3]).toEqual({ titles: { en: 'Choir' } });
    const mapping = (await db.rows('SELECT * FROM people_import_mappings WHERE id = 90'))[0];
    expect(JSON.parse(String(mapping.constants_json))).toEqual({ language: 'pt-BR' });
    expect(JSON.parse(String(mapping.enum_translations_json))).toEqual({ language: { pt: 'pt-BR', inglês: 'en' } });
  });

  it('changes nothing when it runs again', async () => {
    const first = await everything(db);
    await db.migrate();
    expect(await everything(db)).toBe(first);
  });

  it('never touches European Portuguese that was added since', async () => {
    const columns = await db.columns('ministry_i18n');
    await db.exec(`UPDATE settings SET value = '["en","pt","pt-BR","es"]' WHERE key = 'locale.enabled';
      INSERT INTO settings (key, value) VALUES ('site.name.pt', 'Igreja da Graça (Portugal)');
      UPDATE people SET lang = 'pt' WHERE id = (SELECT MAX(id) FROM people);
      INSERT INTO ministry_i18n (${columns.join(', ')}) SELECT ${columns.map((c) => (c === 'locale' ? "'pt'" : c)).join(', ')} FROM ministry_i18n WHERE locale = 'en'`);
    const first = await everything(db);
    await db.migrate();
    expect(await everything(db)).toBe(first);
  });

  it('keeps both values where a church already has both', async () => {
    const both = await open.seeded();
    await addPortuguese(both);
    await both.exec(`INSERT INTO supported_locales (code) VALUES ('pt-BR');
      UPDATE settings SET value = '["en", "pt", "pt-BR"]' WHERE key = 'locale.enabled';
      INSERT INTO settings (key, value) VALUES ('site.name.pt-BR', 'Já brasileira');
      INSERT INTO ministry_i18n (ministry_id, locale, name) SELECT MIN(ministry_id), 'pt-BR', 'Já brasileiro' FROM ministry_i18n`);
    await both.migrate();
    const s = await settings(both);
    expect(JSON.parse(s['locale.enabled'])).toEqual(['en', 'pt-BR']);
    expect(s['site.name.pt-BR']).toBe('Já brasileira');
    expect(s['site.name.pt']).toBe('Igreja da Graça');
    expect(await both.rows(`SELECT locale, name FROM ministry_i18n WHERE locale LIKE 'pt%'
      AND ministry_id = (SELECT MIN(ministry_id) FROM ministry_i18n) ORDER BY locale`)).toMatchObject([
      { locale: 'pt' }, { locale: 'pt-BR', name: 'Já brasileiro' },
    ]);
  });

  it('gives Portuguese back to people who saved a profile in the previous version in between', async () => {
    const window = await open.seeded();
    await addPortuguese(window);
    await window.exec("UPDATE people SET lang = 'pt' WHERE id IN (1, 2, 3); UPDATE people SET lang = NULL WHERE id = 4; UPDATE people SET lang = 'en' WHERE id = 5");
    await window.migrate();
    // The old form knows no pt-BR, so it stores nothing; one person chooses English, one signs up in Portuguese.
    await window.exec("UPDATE people SET lang = NULL WHERE id = 1; UPDATE people SET lang = 'en' WHERE id = 2; UPDATE people SET lang = 'pt' WHERE id = 5");
    await catchUp(window);
    const languages = () => window.rows('SELECT id, lang FROM people WHERE id <= 5 ORDER BY id').then((list) => list.map((r) => r.lang));
    expect(await languages()).toEqual(['pt-BR', 'en', 'pt-BR', null, 'pt-BR']);
    expect(await settings(window)).not.toHaveProperty(['locale.portuguese_people']);
    await window.exec('UPDATE people SET lang = NULL WHERE id = 1');
    await window.migrate();
    await catchUp(window);
    expect(await languages()).toEqual([null, 'en', 'pt-BR', null, 'pt-BR']);
  });

  it('takes Portuguese that the previous version turned on again in between as Brazilian', async () => {
    const window = await open.seeded();
    await addPortuguese(window);
    await window.migrate();
    await window.exec(`UPDATE settings SET value = '["en","pt"]' WHERE key = 'locale.enabled';
      UPDATE settings SET value = 'pt' WHERE key = 'locale.default';
      INSERT INTO settings (key, value) VALUES ('site.name.pt', 'Igreja Nova'), ('site.tagline.pt', ''), ('giving.statement_note.pt', 'Nota nova');
      INSERT INTO campus_settings (campus_id, key, value) VALUES (7, 'site.name.pt', ''), (7, 'site.tagline.pt', 'Norte em comunhão');
      UPDATE announcement_i18n SET locale = 'pt' WHERE locale = 'pt-BR'`);
    await catchUp(window);
    const s = await settings(window);
    expect(JSON.parse(s['locale.enabled'])).toEqual(['en', 'pt-BR']);
    expect(s['locale.default']).toBe('pt-BR');
    expect([s['site.name.pt-BR'], s['site.tagline.pt-BR'], s['site.service_times.pt-BR']]).toEqual(['Igreja Nova', 'Vida em comunhão', 'Domingos, 10h']);
    expect(s['giving.statement_note.pt-BR']).toBe('Nota nova');
    expect(Object.keys(s).filter((key) => key.endsWith('.pt'))).toEqual([]);
    expect(JSON.parse(s['nav.items'])[0].labels).toEqual({ en: 'Visit', 'pt-BR': 'Visite' });
    const campus = sitePairs(await window.rows("SELECT key, value FROM campus_settings WHERE campus_id = 7 AND key LIKE 'site.%'"));
    expect(campus).toEqual({ 'site.name.pt-BR': 'Igreja da Graça Norte', 'site.tagline.pt-BR': 'Norte em comunhão' });
    expect(String((await window.rows("SELECT layout_json FROM custom_pages WHERE id = 'split-page'"))[0].layout_json)).toContain('"pt-BR":');
    expect(await count(window, 'announcement_i18n', 'locale', 'pt')).toBe(0);
    expect(s['locale.portuguese_split']).toBe('done');
  });

  it('joins a translation typed again in the previous version with the one that the migration moved', async () => {
    const window = await open.seeded();
    await addPortuguese(window);
    await window.migrate();
    const text = (table: string, column: string, [key, ...rest]: readonly string[]) =>
      `(SELECT ${column} FROM ${table} ORDER BY ${[key, ...rest].join(', ')} LIMIT 1)`;
    // The fields were shown empty: in every table somebody fills in the first text of one record and leaves the rest.
    // Newcomer tables refuse a row without a label, so every record there gets a new one.
    const all = (table: string) => table.startsWith('newcomer_');
    for (const [table, keys, texts] of translations) {
      const columns = (await window.columns(table)).filter((c) => c !== 'locale' && !texts.includes(c));
      await window.exec(`UPDATE ${table} SET ${texts.map((c) => `${c} = 'Antigo ${c}'`).join(', ')} WHERE locale = 'pt-BR';
        INSERT INTO ${table} (locale, ${[...columns, ...texts].join(', ')})
        SELECT 'pt', ${[...columns, ...texts.map((c, i) => (i === 0 ? (all(table) ? "'Novo'" : `CASE WHEN ${keys[0]} = ${text(table, keys[0], keys)} THEN 'Novo' ELSE '' END`) : all(table) ? 'NULL' : "''"))].join(', ')}
        FROM ${table} WHERE locale = 'pt-BR'`);
    }
    await window.exec(`UPDATE settings SET value = '["en","pt"]' WHERE key = 'locale.enabled';
      UPDATE reg_question_i18n SET option_labels = '{"a":"Antiga A","b":"Antiga B"}' WHERE locale = 'pt-BR';
      UPDATE reg_question_i18n SET option_labels = '{"b":"Nova B"}' WHERE locale = 'pt'`);
    await catchUp(window);
    for (const { option_labels } of await window.rows("SELECT option_labels FROM reg_question_i18n WHERE locale = 'pt-BR'")) {
      expect(JSON.parse(String(option_labels))).toEqual({ a: 'Antiga A', b: 'Nova B' });
    }
    await window.exec("UPDATE reg_question_i18n SET option_labels = 'Antigo option_labels' WHERE locale = 'pt-BR'");
    for (const [table, keys, texts] of translations) {
      const rows = await window.rows(`SELECT * FROM ${table} WHERE locale LIKE 'pt%' ORDER BY ${keys.join(', ')}`);
      expect(rows.length, table).toBe(before[table]);
      for (const row of rows) {
        const typed = all(table) || row[keys[0]] === rows[0][keys[0]];
        expect([row.locale, ...texts.map((c) => row[c])], table).toEqual(['pt-BR', ...texts.map((c, i) => (i === 0 && typed ? 'Novo' : `Antigo ${c}`))]);
      }
    }
  });

  it('also catches up where Portuguese is off but still in a menu', async () => {
    const off = await open.seeded();
    await off.exec(`INSERT INTO settings (key, value) VALUES ('locale.enabled', '["en"]') ON CONFLICT (key) DO UPDATE SET value = excluded.value;
      INSERT INTO settings (key, value) VALUES ('nav.items', '[{"labels":{"pt":"Visite"}}]') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    await off.migrate();
    expect((await settings(off))['locale.portuguese_split']).toBe('catch_up');
    await catchUp(off);
    expect((await settings(off))['nav.items']).toBe('[{"labels":{"pt-BR":"Visite"}}]');
  });

  it('leaves a new installation, and a church without Portuguese, with nothing to catch up', async () => {
    for (const fresh of [await open.empty(), await open.seeded()]) {
      const first = await settings(fresh);
      await fresh.migrate();
      expect(await settings(fresh)).toEqual({ ...first, 'locale.portuguese_split': 'done' });
      expect((await fresh.rows("SELECT code FROM supported_locales WHERE code LIKE 'pt%' ORDER BY code")).map((r) => r.code)).toEqual(['pt', 'pt-BR']);
    }
  });
}
