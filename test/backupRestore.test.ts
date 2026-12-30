import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { runBackup } from '../src/lib/backup';

it('recovers linked multilingual records from the scheduled D1 object into an empty database', async () => {
  const source = env.DB;
  const target = env.REPLAYED_DB;
  const records = [
    "INSERT INTO people(id,first_name,last_name,display_name,email,role) VALUES(71,'Zoé','林','Zoé 林','zoe@example.test','editor')",
    "INSERT INTO households(id,name) VALUES(72,'林家')",
    "INSERT INTO household_members(id,household_id,person_id,display_name,role) VALUES(73,72,71,'Zoé 林','child')",
    "INSERT INTO groups(id,name) VALUES(74,'لقاء الأحد')",
    "INSERT INTO group_members(id,group_id,person_id,display_name) VALUES(75,74,71,'Zoé 林')",
    "INSERT INTO checkin_events(id,name) VALUES(76,'Children''s day')",
    "INSERT INTO checkins(id,event_id,household_id,household_member_id,child_name,security_code,checkin_date) VALUES(77,76,72,73,'Zoé 林','1234','2030-01-01')",
    "INSERT INTO reg_events(id,starts_at) VALUES(78,'2030-01-01 10:00:00')",
    "INSERT INTO registrations(id,event_id,person_id,name,email,status,submission_key) VALUES(79,78,71,'Zoé 林','zoe@example.test','confirmed','restore-79')",
  ];
  await source.batch(records.map(sql => source.prepare(sql)));
  // Same export interface and newline framing as wrangler d1 export --local.
  const [statements] = await source.prepare('PRAGMA miniflare_d1_export(?,?,?);').bind(0, 0).raw<string[]>();
  const dump = statements.join('\n');
  const replies = [Response.json({ result: { signed_url: 'https://storage.invalid/export' } }), new Response(dump)];
  await runBackup({ DB: source, MEDIA: env.MEDIA, CF_ACCOUNT_ID: 'local', D1_DATABASE_ID: 'local', D1_EXPORT_TOKEN: 'fake' },
    new Date('2030-01-01T00:00:00Z'), (async () => replies.shift()!) as typeof fetch);
  const stored = await env.MEDIA.get('backups/2030-01-01.sql');
  const sql = await stored!.text();
  expect(sql).toBe(dump);
  // Keep the exporter's statement boundaries (including multiline triggers).
  let offset = 0;
  const queries = statements.map(statement => {
    const query = sql.slice(offset, offset + statement.length);
    offset += statement.length + 1;
    return query;
  });
  // Miniflare interleaves table creation and inserts. A referenced table
  // must exist even with deferred foreign keys (e.g. supported_locales).
  const phase = (query: string) => /^(PRAGMA|CREATE TABLE|CREATE UNIQUE INDEX)/i.test(query) ? 0 : /^INSERT/i.test(query) ? 1 : 2;
  queries.sort((a, b) => phase(a) - phase(b));
  await target.batch(queries.map(query => target.prepare(query)));
  expect(await target.prepare('PRAGMA foreign_key_check').raw()).toEqual([]);
  for (const insert of records) {
    const table = insert.split(' ')[2].split('(')[0];
    const query = 'SELECT * FROM ' + table + ' ORDER BY id';
    expect(await target.prepare(query).raw(), table).toEqual(await source.prepare(query).raw());
  }
});
