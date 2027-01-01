// Prayers, event admins and campus buttons with several campuses, on the built worker: D1 (test/e2e)
// and PostgreSQL (test/e2e-pg). The super administrator belongs to the main campus only. Made-up data.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { loadDict, t } from '../../src/lib/i18n';
import { SUPPORTED_LOCALES } from '../../src/lib/locales';
import { clearModuleCache, MODULE_KEYS } from '../../src/lib/modules';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const PAGE = '/en/my/prayer';
const [HILL, DALE] = [96, 97];
const LEADER = 9601;
const GROUP = 9600;
const EVENT = 9600;
const SELECT = 'name="campus_id"';

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await run(opened.db); } finally { await opened.end(); }
}
const run = (...statements: string[]) => withDb(async (db) => { for (const statement of statements) await db.prepare(statement).run(); });
const as = async (id: number, email: string, campus: string) => ({
  cookie: `${SESSION_COOKIE}=${await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id, email, sessionEpoch: 0 })}; ${CAMPUS_COOKIE}=${campus}`,
});
const admin = (campus: string) => as(1, 'admin@example.com', campus);
const leader = () => as(LEADER, 'hill-leader@example.test', 'prayer-hill');
const page = async (tab: string, headers: Record<string, string>, path = PAGE) => (await get(`${path}?tab=${tab}`, headers)).text();
const send = (fields: Record<string, string>, headers: Record<string, string>) =>
  post(PAGE, new URLSearchParams({ _action: 'post', tab: 'church', ...fields }).toString(), headers);
const stored = () => withDb(async (db) => (await db.prepare("SELECT body, campus_id FROM prayer_items WHERE body LIKE 'Campus %' ORDER BY id")
  .all<{ body: string; campus_id: number }>()).results.map((row) => [row.body, Number(row.campus_id)]));
const options = (html: string, name: string) => [...html.split(`name="${name}"`)[1].split('</select>')[0].matchAll(/<option([^>]*)>([^<]*)/g)]
  .map(([, attributes, label]) => `${/\bselected\b/.test(attributes) ? '*' : ''}${label.trim()}`);
const buttons = (html: string) => [...html.split('data-choose-campus')[1].split('</form>')[0].matchAll(/<button[^>]*>([^<]*)/g)].map((match) => match[1]);

export function prayerCampusCases() {
  describe('the prayer page with several campuses', () => {
    const clean = () => run(
      "DELETE FROM prayer_items WHERE body LIKE 'Campus %'", `DELETE FROM event_admins WHERE reg_event_id = ${EVENT}`,
      `DELETE FROM reg_event_i18n WHERE event_id = ${EVENT}`, `DELETE FROM reg_events WHERE id = ${EVENT}`,
      `DELETE FROM group_members WHERE group_id = ${GROUP}`, `DELETE FROM groups WHERE id = ${GROUP}`,
      `DELETE FROM campus_modules WHERE campus_id IN (1, ${HILL}, ${DALE})`, `DELETE FROM campus_memberships WHERE campus_id IN (${HILL}, ${DALE})`,
      `DELETE FROM people WHERE id = ${LEADER}`, 'UPDATE campuses SET active = 1', `DELETE FROM campuses WHERE id IN (${HILL}, ${DALE})`,
    );
    beforeEach(async () => {
      await clean();
      await run(
        ...['portal', 'registration'].map((key) => `INSERT INTO settings (key, value) VALUES ('module.${key}', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`),
        `INSERT INTO campuses (id, slug, name) VALUES (${HILL}, 'prayer-hill', 'Prayer Hill')`,
        `INSERT INTO campuses (id, slug, name) VALUES (${DALE}, 'prayer-dale', 'Prayer Dale')`,
        // Dale uses every feature except the portal and Groups.
        ...MODULE_KEYS.map((key) => `INSERT INTO campus_modules (campus_id, module_key, enabled) VALUES (${DALE}, '${key}', ${key === 'portal' || key === 'groups' ? 0 : 1})`),
        `INSERT INTO people (id, display_name, email, home_campus_id) VALUES (${LEADER}, 'Hill Leader', 'hill-leader@example.test', ${HILL})`,
        `INSERT INTO campus_memberships (campus_id, person_id, role, active) VALUES (${HILL}, ${LEADER}, 'member', 1) ON CONFLICT (campus_id, person_id) DO NOTHING`,
        `INSERT INTO groups (id, campus_id, name) VALUES (${GROUP}, ${HILL}, 'Hill circle')`,
        `INSERT INTO group_members (group_id, campus_id, person_id, display_name, is_admin) VALUES (${GROUP}, ${HILL}, 1, 'Admin', 0), (${GROUP}, ${HILL}, ${LEADER}, 'Hill Leader', 1)`,
        `INSERT INTO reg_events (id, campus_id, starts_at, active) VALUES (${EVENT}, ${HILL}, '2099-01-01 10:00:00', 1)`,
        `INSERT INTO reg_event_i18n (event_id, campus_id, locale, title) VALUES (${EVENT}, ${HILL}, 'en', 'Hill retreat')`,
      );
      clearModuleCache();
    });
    afterEach(clean);

    it('lets the leaders in Hill see and approve prayers of a super administrator who is not a member there', async () => {
      const all = await admin('all');
      for (const person of [1, LEADER]) {
        const added = await post(`/admin/registration/${EVENT}`, `action=addEventAdmin&person_id=${person}`, all);
        expect([added.status, added.headers.get('location')?.includes('saved')]).toEqual([303, true]);
      }
      expect(await withDb(async (db) => (await db.prepare(`SELECT campus_id FROM event_admins WHERE reg_event_id = ${EVENT}`).all<{ campus_id: number }>()).results.map((row) => Number(row.campus_id)))).toEqual([HILL, HILL]);
      await send({ scope: 'group', group_id: String(GROUP), body: 'Campus group prayer' }, all);
      await send({ scope: 'event', reg_event_id: String(EVENT), body: 'Campus event prayer' }, all);
      expect(await stored()).toEqual([['Campus group prayer', HILL], ['Campus event prayer', HILL]]);

      const name = await withDb((db) => db.prepare('SELECT display_name FROM people WHERE id = 1').first<string>('display_name'));
      const notes = (html: string) => (html.match(/class="prayer-note[\s\S]*?<\/p>/g) ?? []).filter((note) => note.includes('Campus '));
      const waiting = notes(await page('pending', await leader()));
      expect([waiting.length, waiting.every((note) => note.includes(`>${name}</span>`)), waiting.join().includes('admin@example.com')]).toEqual([2, true, false]);
      expect(await page('', await leader(), '/en/my')).toContain(t('en', 'portal.dashboard.pendingPrayerItems', { count: 2 }));
      expect(notes(await page('pending', await admin('main')))).toEqual([]);

      const items = await withDb(async (db) => (await db.prepare("SELECT id FROM prayer_items WHERE body LIKE 'Campus %'").all<{ id: number }>()).results);
      for (const { id } of items) expect((await post(PAGE, `_action=approve&item_id=${id}&tab=pending`, await leader())).headers.get('location')).toBe(`${PAGE}?tab=pending&ok=approved`);
      expect(await page('', await leader(), '/en/my')).not.toContain(t('en', 'portal.dashboard.pendingPrayerItems', { count: 2 }));
      for (const [tab, body] of [['groups', 'Campus group prayer'], ['events', 'Campus event prayer']]) {
        const [note] = notes(await page(tab, await leader()));
        expect([note.includes(body), note.includes(`>${name}</span>`)]).toEqual([true, true]);
        expect(notes(await page(tab, await admin('main')))).toEqual([]);
      }
    });

    it('asks for the campus of a church prayer and keeps what was typed', async () => {
      const all = await admin('all');
      const campuses = options(await page('church', all), 'campus_id');
      expect([campuses.includes('Prayer Hill'), campuses.includes('Prayer Dale'), campuses[0]]).toEqual([true, false, '— Select a campus —']);
      expect((await page('church', await leader())).includes(SELECT)).toBe(false);

      // No campus, one without the portal, and one that does not exist.
      for (const campus_id of ['', String(DALE), '999999']) {
        const refused = await send({ scope: 'church', group_id: String(GROUP), campus_id, body: 'Campus <b>church</b> & 祈り' }, all);
        const html = await refused.text();
        expect([refused.status, html.includes('Nothing was saved. Choose one campus first.')]).toEqual([409, true]);
        expect(html).toMatch(/<textarea[^>]*>Campus &lt;b&gt;church&lt;\/b&gt; &amp; 祈り<\/textarea>/);
        expect(options(html, 'scope').filter((option) => option.startsWith('*'))).toEqual(['*Church (needs admin approval)']);
        expect(options(html, 'group_id').filter((option) => option.startsWith('*'))).toEqual(['*Hill circle']);
      }
      expect(await stored()).toEqual([]);
      expect((await send({ scope: 'church', campus_id: String(HILL), body: 'Campus church' }, all)).headers.get('location')).toBe(`${PAGE}?tab=church&ok=posted`);
      expect(await stored()).toEqual([['Campus church', HILL]]);

      // The form was opened under All campuses, and another campus was selected since.
      const other = await send({ scope: 'church', campus_id: String(HILL), body: 'Campus other' }, await admin('main'));
      expect([other.status, (await other.text()).includes('>Campus other</textarea>')]).toEqual([409, true]);
      // So is a group prayer from a form opened under All campuses, or for another campus; a private one is not.
      for (const [opened_for, scope, status] of [['all', 'group', 409], [String(HILL), 'church', 409], ['1', 'church', 303], ['all', 'private', 303]] as const) {
        const answer = await send({ scope, opened_for, group_id: String(GROUP), body: 'Campus swapped' }, await admin('main'));
        expect([opened_for, scope, answer.status]).toEqual([opened_for, scope, status]);
        if (status === 409) expect(await answer.text()).toContain('>Campus swapped</textarea>');
      }
      expect((await page('church', all)).includes('name="opened_for" value="all"')).toBe(true);
      await run("DELETE FROM prayer_items WHERE body = 'Campus swapped'");

      // The notice of an earlier prayer, still in the address, does not stand beside the refusal.
      const again = await (await post(`${PAGE}?tab=church&ok=posted`, '_action=post&scope=church&campus_id=&body=Campus+again', all)).text();
      expect([again.includes('Prayer request posted.'), again.includes('Nothing was saved.')]).toEqual([false, true]);
      // Nobody else can choose a campus this way.
      expect((await send({ scope: 'church', campus_id: '1', body: 'Campus other' }, await leader())).status).toBe(409);
      expect((await stored()).length).toBe(1);
    });

    it('uses the only active campus, and shows a private prayer in every campus', async () => {
      await send({ scope: 'private', campus_id: '', body: 'Campus private' }, await admin('all'));
      for (const campus of ['all', 'main', 'prayer-hill']) expect(await page('mine', await admin(campus))).toContain('Campus private');
      for (const tab of ['church', 'mine', 'pending']) expect(await page(tab, await leader())).not.toContain('Campus private');

      await run(`UPDATE campuses SET active = 0 WHERE id <> ${HILL}`);
      expect((await page('church', await admin('all'))).includes(SELECT)).toBe(false);
      expect((await send({ scope: 'church', body: 'Campus only' }, await admin('all'))).status).toBe(303);
      expect((await stored()).at(-1)).toEqual(['Campus only', HILL]);
    });

    it('offers only campuses where the feature is switched on', async () => {
      const offered = async (path: string) => buttons(await (await get(path, await admin('all'))).text());
      const groups = await offered('/admin/groups');
      expect([groups.includes('Prayer Hill'), groups.includes('Prayer Dale')]).toEqual([true, false]);
      expect(await offered('/admin/missions/new')).toContain('Prayer Dale');
      const community = await (await get('/admin/community', await admin('all'))).text();
      const choice = community.split('data-choose-campus')[1].split('</section>')[0];
      expect([choice.includes('Prayer Hill'), choice.includes('Prayer Dale')]).toEqual([true, false]);
      await run(...[1, HILL].map((campus) => `INSERT INTO campus_modules (campus_id, module_key, enabled) VALUES (${campus}, 'groups', 0)`));
      const none = await (await get('/admin/groups', await admin('all'))).text();
      expect([buttons(none), none.includes('This feature is switched off in every active campus.')]).toEqual([[], true]);
    });

    it('says it in every language', async () => {
      for (const key of ['portal.prayer.campusHint', 'admin.chooseCampus.none']) {
        const seen = new Set<string>();
        for (const lang of SUPPORTED_LOCALES) {
          await loadDict(lang);
          seen.add(t(lang, key));
        }
        expect([key, seen.size]).toEqual([key, SUPPORTED_LOCALES.length]);
      }
    });
  });
}
