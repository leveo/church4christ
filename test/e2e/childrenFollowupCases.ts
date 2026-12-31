// Follow-up cases for children's check-in, run against the built worker on D1
// (test/e2e) and PostgreSQL (test/e2e-pg). Forms are read from the rendered
// page, the way a browser submits them, so an old page can be replayed later.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { todayInTz } from '../../src/lib/dates';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { HOUSEHOLD_TRIES, PICKUP_TRIES, takePickupTry } from '../../src/lib/pickupLimit';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const KIOSK = '/kiosk/devkiosk1234567890abcdef12345678';
const TODAY = '/admin/children?tab=today';
const RECORDED = 'This pickup has already been recorded.';
const WRONG = 'That code does not match';
const STAFF = 'Please ask a staff member for help';
const CHANGED = 'Nothing was saved because this household has changed';

async function withDb(run: (db: AppDb) => Promise<void>) {
  const opened = openDb(env as unknown as DbEnv);
  try {
    await run(opened.db);
  } finally {
    await opened.end();
  }
}

async function session(id: number, email: string, recent = false): Promise<string> {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  const now = Math.floor(Date.now() / 1000);
  const options = recent ? { authMethod: 'email_otp' as const, authTime: now, stepUpTime: now } : undefined;
  return `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 }, options)}`;
}
const admin = () => session(1, 'admin@example.com');

/** Hidden fields of the first form on the page that contains every marker. */
function form(html: string, ...markers: string[]): URLSearchParams {
  const found = [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)].map(match => match[0])
    .find(text => markers.every(marker => text.includes(marker)));
  expect(found, 'form with ' + markers.join(', ')).toBeTruthy();
  const fields = new URLSearchParams();
  for (const [input] of found!.matchAll(/<input\b[^>]*type="hidden"[^>]*>/g)) {
    const name = input.match(/name="([^"]*)"/)?.[1];
    if (name) fields.append(name, (input.match(/value="([^"]*)"/)?.[1] ?? '').replaceAll('&amp;', '&'));
  }
  return fields;
}

const receipt = (html: string) => html.match(/<p class="kiosk-pickup-code[^"]*">([^<]+)<\/p>/)?.[1];
const other = (code: string) => (code === 'AAAA' ? 'BBBB' : 'AAAA');

async function family(db: AppDb, name: string, children: number) {
  const household = (await db.prepare('INSERT INTO households (name) VALUES (?) RETURNING id').bind(name).first<{ id: number }>())!.id;
  const members: number[] = [];
  for (let i = 1; i <= children; i++) {
    members.push((await db.prepare("INSERT INTO household_members (household_id, display_name, role) VALUES (?, ?, 'child') RETURNING id")
      .bind(household, `${name} ${i}`).first<{ id: number }>())!.id);
  }
  return { household, members, url: `${KIOSK}/household/${household}` };
}

async function room(db: AppDb): Promise<number> {
  return (await db.prepare("INSERT INTO checkin_events (name, active) VALUES ('Followup Room', 1) RETURNING id").first<{ id: number }>())!.id;
}

async function admit(url: string, event: number, members: number[]): Promise<string> {
  const fields = form(await (await get(url)).text(), 'value="checkin"');
  fields.set('event', String(event));
  for (const id of members) fields.append('member', String(id));
  const code = receipt(await (await post(url, fields.toString())).text());
  expect(code).toBeTruthy();
  return code!;
}

const visit = (db: AppDb, member: number) => db
  .prepare('SELECT id, security_code, checked_out_at FROM checkins WHERE household_member_id = ? ORDER BY id DESC LIMIT 1')
  .bind(member).first<{ id: number; security_code: string; checked_out_at: string | null }>();

export function childrenFollowupCases() {
  describe('pickup code entry', () => {
    const from = (address: string) => ({ 'cf-connecting-ip': address });
    /** The page after a checkout. An error page asks for staff too, so the status counts. */
    const pickup = async (url: string, id: number, code: string, address: string) => {
      const response = await post(url, `action=checkout&checkinId=${id}&code=${code}`, from(address));
      expect(response.status).toBe(200);
      return response.text();
    };

    /** Tries are counted per ten-minute window. Start over if a run crossed into the next one. */
    const inOneWindow = async (run: (db: AppDb) => Promise<void>) => {
      const window = () => Math.floor(Date.now() / 600_000);
      const started = window();
      try {
        await withDb(run);
      } catch (error) {
        if (window() === started) throw error;
        await withDb(run);
      }
    };

    it('pauses one household on one connection and nobody else', () => inOneWindow(async db => {
      const event = await room(db);
      const oak = await family(db, 'Oak', 2);
      const elm = await family(db, 'Elm', 1);
      const code = await admit(oak.url, event, oak.members);
      const elmCode = await admit(elm.url, event, elm.members);
      const [first, second] = [(await visit(db, oak.members[0]))!, (await visit(db, oak.members[1]))!];

      // A correct code does not use up the allowance.
      expect(await pickup(oak.url, first.id, code, '192.0.2.10')).not.toContain(STAFF);
      expect((await visit(db, oak.members[0]))!.checked_out_at).toBeTruthy();
      const recorded = await pickup(oak.url, first.id, code, '192.0.2.10');
      expect(recorded).toContain(RECORDED);

      // Requests sent together count as well as requests sent in turn.
      const pages = await Promise.all(Array.from({ length: 24 }, () => pickup(oak.url, second.id, other(code), '192.0.2.10')));
      const checked = pages.filter(page => page.includes(WRONG)).length;
      expect(checked).toBeGreaterThanOrEqual(5);
      expect(checked).toBeLessThanOrEqual(10);
      expect(pages.filter(page => page.includes(STAFF))).toHaveLength(24 - checked);

      const paused = await pickup(oak.url, second.id, code, '192.0.2.10');
      expect(paused).toContain(STAFF);
      expect(paused).toBe(await pickup(oak.url, second.id, other(code), '192.0.2.10'));
      expect((await visit(db, oak.members[1]))!.checked_out_at).toBeNull();

      // A finished pickup still shows its one page, whatever code is sent.
      for (const value of [code, other(code), '']) {
        expect(await pickup(oak.url, first.id, value, '192.0.2.10')).toBe(recorded);
      }
      // Another family at the same tablet, and this family elsewhere, are unaffected.
      await pickup(elm.url, (await visit(db, elm.members[0]))!.id, elmCode, '192.0.2.10');
      expect((await visit(db, elm.members[0]))!.checked_out_at).toBeTruthy();
      await pickup(oak.url, second.id, code, '192.0.2.11');
      expect((await visit(db, oak.members[1]))!.checked_out_at).toBeTruthy();
    }));

    it('pauses one household for everybody after wrong codes from many connections', () => inOneWindow(async db => {
      const event = await room(db);
      const oak = await family(db, 'Larch', 1);
      const elm = await family(db, 'Linden', 1);
      const [code, elmCode] = [await admit(oak.url, event, oak.members), await admit(elm.url, event, elm.members)];
      const { id } = (await visit(db, oak.members[0]))!;
      // All but the last try are taken directly, the way the page takes them.
      for (let i = 0; i < HOUSEHOLD_TRIES - 1; i++) {
        const address = `192.0.2.${100 + Math.floor(i / PICKUP_TRIES)}`;
        expect(await takePickupTry(scopeDatabase(db, 1), { secret: KIOSK.split('/').at(-1)!, householdId: oak.household, address })).not.toBeNull();
      }
      expect(await pickup(oak.url, id, other(code), '192.0.2.119')).toContain(WRONG);
      expect(await pickup(oak.url, id, code, '192.0.2.120')).toContain(STAFF);
      expect((await visit(db, oak.members[0]))!.checked_out_at).toBeNull();
      await pickup(elm.url, (await visit(db, elm.members[0]))!.id, elmCode, '192.0.2.120');
      expect((await visit(db, elm.members[0]))!.checked_out_at).toBeTruthy();
      const cookie = await admin();
      const fields = form(await (await get(TODAY, { cookie })).text(), `name="checkinId" value="${id}"`);
      expect((await post(TODAY, fields.toString(), { cookie })).headers.get('location')).toBe(TODAY);
      expect((await visit(db, oak.members[0]))!.checked_out_at).toBeTruthy();
    }));

    it('leaves a visit of another family alone and does not count it', () => inOneWindow(async db => {
      const event = await room(db);
      const oak = await family(db, 'Poplar', 1);
      const elm = await family(db, 'Alder', 1);
      const [code, elmCode] = [await admit(oak.url, event, oak.members), await admit(elm.url, event, elm.members)];
      const [mine, theirs] = [(await visit(db, oak.members[0]))!.id, (await visit(db, elm.members[0]))!.id];
      for (const page of await Promise.all(Array.from({ length: PICKUP_TRIES + 2 }, () => pickup(oak.url, theirs, elmCode, '192.0.2.40')))) {
        expect(page).toContain(STAFF);
        expect(page).not.toContain('Alder');
      }
      expect((await visit(db, elm.members[0]))!.checked_out_at).toBeNull();
      // This family still has every try, and the other one can finish its own pickup.
      await pickup(oak.url, mine, code, '192.0.2.40');
      expect((await visit(db, oak.members[0]))!.checked_out_at).toBeTruthy();
      await pickup(elm.url, theirs, elmCode, '192.0.2.40');
      const closed = await visit(db, elm.members[0]);
      expect(closed!.checked_out_at).toBeTruthy();
      const after = await pickup(oak.url, theirs, elmCode, '192.0.2.40');
      expect(after).toContain(STAFF);
      expect(after).not.toContain(RECORDED);
      expect(await visit(db, elm.members[0])).toEqual(closed);
    }));

    it('does not let an empty code be sent by accident', () => withDb(async db => {
      const oak = await family(db, 'Sorrel', 1);
      await admit(oak.url, await room(db), oak.members);
      expect((await (await get(oak.url)).text()).match(/<input[^>]*name="code"[^>]*>/)![0]).toMatch(/\srequired\b/);
    }));

    it('lets a large family collect every child in turn', () => withDb(async db => {
      const event = await room(db);
      const oak = await family(db, 'Maple', 13);
      const code = await admit(oak.url, event, oak.members);
      for (const member of oak.members) {
        await pickup(oak.url, (await visit(db, member))!.id, code, '192.0.2.30');
        expect((await visit(db, member))!.checked_out_at).toBeTruthy();
      }
    }));

    it('leaves staff checkout available during a pause', () => inOneWindow(async db => {
      const event = await room(db);
      const oak = await family(db, 'Ash', 1);
      const code = await admit(oak.url, event, oak.members);
      const { id } = (await visit(db, oak.members[0]))!;
      for (let i = 0; i < 12; i++) await pickup(oak.url, id, other(code), '192.0.2.20');
      expect(await pickup(oak.url, id, code, '192.0.2.20')).toContain(STAFF);
      const cookie = await admin();
      const fields = form(await (await get(TODAY, { cookie })).text(), `name="checkinId" value="${id}"`);
      expect((await post(TODAY, fields.toString(), { cookie })).status).toBe(303);
      expect((await visit(db, oak.members[0]))!.checked_out_at).toBeTruthy();
    }));
  });

  it('keeps a later visit open when an older Today page is submitted', () => withDb(async db => {
    const event = await room(db);
    const oak = await family(db, 'Birch', 1);
    const cookie = await admin();
    const code = await admit(oak.url, event, oak.members);
    const first = (await visit(db, oak.members[0]))!;
    const marker = `name="checkinId" value="${first.id}"`;
    const old = form(await (await get(TODAY, { cookie })).text(), marker);
    await post(oak.url, `action=checkout&checkinId=${first.id}&code=${code}`);
    await admit(oak.url, event, oak.members);
    const later = (await visit(db, oak.members[0]))!;
    expect(later).toMatchObject({ id: first.id, checked_out_at: null });

    const refused = await post(TODAY, old.toString(), { cookie });
    expect(refused.status).toBe(303);
    expect(await visit(db, oak.members[0])).toEqual(later);
    const page = await (await get(refused.headers.get('location')!, { cookie })).text();
    expect(page).toContain('role="alert"');
    // The fresh page checks out the current visit.
    expect((await post(TODAY, form(page, marker).toString(), { cookie })).headers.get('location')).toBe(TODAY);
    expect((await visit(db, oak.members[0]))!.checked_out_at).toBeTruthy();
  }));

  it('takes a second click on checkout for the same visit calmly', () => withDb(async db => {
    const oak = await family(db, 'Juniper', 1);
    const cookie = await admin();
    await admit(oak.url, await room(db), oak.members);
    const page = await (await get(TODAY, { cookie })).text();
    const fields = form(page, `name="checkinId" value="${(await visit(db, oak.members[0]))!.id}"`);
    // One campus needs no campus column.
    expect(page).not.toMatch(/<th[^>]*>Campus<\/th>/);
    const clicks = await Promise.all([1, 2].map(() => post(TODAY, fields.toString(), { cookie })));
    const closed = await visit(db, oak.members[0]);
    expect(closed!.checked_out_at).toBeTruthy();
    clicks.push(await post(TODAY, fields.toString(), { cookie }));
    expect(clicks.map(response => response.headers.get('location'))).toEqual([TODAY, TODAY, TODAY]);
    expect(await visit(db, oak.members[0])).toEqual(closed);
  }));

  it('closes the household when the last adult leaves with a child checked in', () => withDb(async db => {
    const oak = await family(db, 'Yew', 2);
    await db.prepare(`INSERT INTO household_members (household_id, person_id, display_name, role, is_primary, is_owner)
      VALUES (?, 1, 'Admin', 'adult', 1, 1)`).bind(oak.household).run();
    const cookie = await admin();
    const code = await admit(oak.url, await room(db), [oak.members[0]]);
    const { id } = (await visit(db, oak.members[0]))!;
    const leave = form(await (await get('/en/profile', { cookie })).text(), 'leaveHousehold');
    expect((await post('/en/profile', leave.toString(), { cookie })).headers.get('location')).toBe('/en/profile?household=1');
    expect((await get(oak.url)).status).toBe(404);
    expect(await (await get(`${KIOSK}?q=Yew`)).text()).not.toContain('/household/' + oak.household);
    expect((await db.prepare('SELECT id FROM household_members WHERE household_id = ?').bind(oak.household).all()).results)
      .toEqual([{ id: oak.members[0] }]);
    // A second click says that the household changed, and staff can finish the visit.
    const again = await post('/en/profile', leave.toString(), { cookie });
    expect(again.status).toBe(200);
    expect(await again.text()).toContain(CHANGED);
    const today = await (await get(TODAY, { cookie })).text();
    expect(today).toContain(code);
    await post(TODAY, form(today, `name="checkinId" value="${id}"`).toString(), { cookie });
    expect((await visit(db, oak.members[0]))!.checked_out_at).toBeTruthy();
  }));

  it('refuses to leave only children, and shows staff a household without an adult', () => withDb(async db => {
    const oak = await family(db, 'Rowan', 2);
    const cookie = await admin();
    const person = (await db.prepare("INSERT INTO people (display_name, email) VALUES ('Rowan Adult', 'rowan@example.com') RETURNING id").first<{ id: number }>())!.id;
    // The scoped page only knows people of its campus.
    await db.prepare('INSERT INTO campus_memberships (campus_id, person_id) VALUES (1, ?) ON CONFLICT DO NOTHING').bind(person).run();
    const adult = (await db.prepare(`INSERT INTO household_members (household_id, person_id, display_name, role, is_primary)
      VALUES (?, ?, 'Rowan Adult', 'adult', 1) RETURNING id`).bind(oak.household, person).first<{ id: number }>())!.id;
    const path = '/admin/people/' + person;
    const rows = async () => (await db.prepare('SELECT * FROM household_members WHERE household_id = ? ORDER BY id').bind(oak.household).all<{ id: number }>()).results;
    const LAST = 'Nothing was changed. This is the last adult in the household.';
    const show = async () => (await get(path, { cookie })).text();
    const before = await rows();
    const html = await show();
    const unlink = form(html, 'unlinkHousehold').toString();
    const child = form(html, 'setMemberRole', `name="member_id" value="${adult}"`);
    child.set('role', 'child');
    for (const body of [unlink, child.toString()]) {
      const refused = await post(path, body, { cookie });
      expect(refused.status).toBe(200);
      expect(await refused.text()).toContain(LAST);
    }
    expect(await rows()).toEqual(before);
    expect((await get(oak.url)).status).toBe(200);
    // Staff remove the children one by one. One with a check-in stays.
    await admit(oak.url, await room(db), [oak.members[0]]);
    const remove = (member: number) => form(html, 'removeDependent', `name="member_id" value="${member}"`).toString();
    const kept = await post(path, remove(oak.members[0]), { cookie });
    expect(kept.status).toBe(200);
    expect(await kept.text()).toContain('has earlier check-ins and stays in the household');
    expect((await post(path, remove(oak.members[1]), { cookie })).headers.get('location')).toBe(path + '?saved=1');
    expect((await rows()).map(row => row.id)).toEqual([oak.members[0], adult]);
    expect(await (await post(path, remove(oak.members[1]), { cookie })).text()).toContain(CHANGED);
    // An owner request without a member saves nothing and does not say so.
    const strong = await session(1, 'admin@example.com', true);
    expect((await post(path, 'action=unsetOwner', { cookie: strong })).headers.get('location')).toBeNull();

    // The profile can be deleted all the same. The household stays, and staff see it.
    const notice = 'id="households-without-adult"';
    // Families of other cases are on the list as well.
    const listed = async () => {
      const html = await (await get('/admin/people', { cookie })).text();
      const start = html.indexOf(notice);
      return start < 0 ? '' : html.slice(start, html.indexOf('</details>', start));
    };
    expect(await listed()).not.toContain('>Rowan<');
    expect((await post(path, 'action=delete', { cookie: strong })).headers.get('location')).toBe('/admin/people/?deleted=1');
    const list = await listed();
    expect(list).toMatch(/Households without an adult \(\d+\)/);
    expect(list).toContain('>Rowan<');
    expect(list).toContain('Rowan 1');
    expect((await get(oak.url)).status).toBe(200);
    // It shows no children's names to staff who may only look at the directory.
    await db.prepare("INSERT INTO people (id, display_name, email, role, admin_areas) VALUES (7801, 'Viewer', 'viewer@example.com', 'admin', '')").run();
    await db.prepare("INSERT INTO campus_memberships (campus_id, person_id, role) VALUES (1, 7801, 'admin') ON CONFLICT (campus_id, person_id) DO UPDATE SET role = 'admin'").run();
    const viewer = await get('/admin/people', { cookie: await session(7801, 'viewer@example.com') });
    expect(viewer.status).toBe(200);
    const plain = await viewer.text();
    expect(plain).not.toContain(notice);
    expect(plain).not.toContain('Rowan 1');
    // The list to link an adult to marks it.
    const single = (await db.prepare("INSERT INTO people (display_name, email) VALUES ('Rowan Aunt', 'aunt@example.com') RETURNING id").first<{ id: number }>())!.id;
    await db.prepare('INSERT INTO campus_memberships (campus_id, person_id) VALUES (1, ?) ON CONFLICT DO NOTHING').bind(single).run();
    const link = await (await get('/admin/people/' + single, { cookie })).text();
    expect(link).toContain('Rowan (No adult)');
    expect((await post('/admin/people/' + single, `action=linkHousehold&household_id=${oak.household}`, { cookie })).status).toBe(303);
    expect(await listed()).not.toContain('>Rowan<');
  }));

  it('lists a child whose campus was switched off under All campuses', () => withDb(async db => {
    const cookie = await admin();
    try {
      await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (87, 'lake', 'Lake')").run();
      await db.prepare("INSERT INTO households (id, name, campus_id) VALUES (870, 'Willow', 87)").run();
      await db.prepare("INSERT INTO household_members (id, household_id, display_name, role, campus_id) VALUES (870, 870, 'Willow One', 'child', 87)").run();
      await db.prepare("INSERT INTO checkin_events (id, name, campus_id) VALUES (870, 'Lake Room', 87)").run();
      await db.prepare(`INSERT INTO checkins (event_id, household_id, household_member_id, child_name, security_code, checkin_date, campus_id)
        VALUES (870, 870, 870, 'Willow One', 'KL23', ?, 87)`).bind(todayInTz()).run();
      await db.prepare('UPDATE campuses SET active = 0 WHERE id = 87').run();
      const { id } = (await visit(db, 870))!;
      for (const headers of [{ cookie }, { cookie: cookie + '; c4c_campus=all' }]) {
        const page = await get(TODAY, headers);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain('Willow One');
        expect(html).toMatch(/<th[^>]*>Campus<\/th>/);
        expect(html).toMatch(/<td[^>]*>Lake<\/td>/);
        expect(html).toContain('Willow · Lake Room · Lake');
      }
      // One chosen campus needs no column.
      expect(await (await get(TODAY, { cookie: cookie + '; c4c_campus=main' })).text()).not.toMatch(/<th[^>]*>Campus<\/th>/);
      // The kiosk and event settings still belong to the one active campus.
      expect(await (await get('/admin/children?tab=events', { cookie })).text()).not.toContain('Lake Room');
      expect(await (await get('/admin/children?tab=kiosk', { cookie })).text()).toContain('id="kiosk-url"');
      const fields = form(await (await get(TODAY, { cookie })).text(), `name="checkinId" value="${id}"`);
      expect((await post(TODAY, fields.toString(), { cookie })).status).toBe(303);
      expect((await visit(db, 870))!.checked_out_at).toBeTruthy();
    } finally {
      for (const table of ['checkins', 'checkin_events', 'household_members', 'households']) {
        await db.prepare(`DELETE FROM ${table} WHERE campus_id = 87`).run();
      }
      await db.prepare('DELETE FROM campuses WHERE id = 87').run();
    }
  }));

  it('returns to a usable campus after the chosen one is switched off', () => withDb(async db => {
    try {
      await db.prepare("INSERT INTO campuses (id, slug, name, active) VALUES (88, 'hill', 'Hill', 0)").run();
      const cookie = await admin();
      const stale = { cookie: cookie + '; c4c_campus=hill' };
      for (const path of ['/admin', '/admin/children?tab=today', '/en/my', '/en/']) {
        const response = await get(path, stale);
        expect(response.status, path).toBe(200);
        expect(response.headers.get('set-cookie'), path).toMatch(/c4c_campus=(?:deleted)?;/);
      }
      // Visitors carry the same cookie.
      expect((await get('/en/', { cookie: 'c4c_campus=hill' })).status).toBe(200);
      // A link that names the campus, and a change sent from its old page, are refused.
      expect((await get('/admin?campus=hill', { cookie })).status).toBe(403);
      expect((await post('/admin/children?tab=events', 'action=save-event&name=HillRoom', stale)).status).toBe(403);
      expect(await db.prepare("SELECT id FROM checkin_events WHERE name = 'HillRoom'").first()).toBeNull();
      // Only a campus that was switched off is forgotten.
      expect((await get('/en/', { cookie: 'c4c_campus=unknown' })).status).toBe(404);
      expect((await get('/en/', { cookie: 'c4c_campus=all' })).status).toBe(200);
      // An events form keeps the campus it was opened for, even once the browser forgot it.
      await db.prepare('UPDATE campuses SET active = 1 WHERE id = 88').run();
      const events = '/admin/children?tab=events';
      const page = await (await get(events, stale)).text();
      expect(page).toContain(`action="${events}&amp;page_campus=88"`);
      const old = form(page, 'value="save-event"', 'required');
      old.set('name', 'HillRoom');
      await db.prepare('UPDATE campuses SET active = 0 WHERE id = 88').run();
      expect((await post(events + '&page_campus=88', old.toString(), { cookie })).status).toBe(409);
      expect(await db.prepare("SELECT id FROM checkin_events WHERE name = 'HillRoom'").first()).toBeNull();
      // Losing access to a campus that is still active is not the same thing.
      await db.prepare('UPDATE campuses SET active = 1 WHERE id = 88').run();
      const editor = await session(2, 'pastor.david@example.com');
      expect((await get('/admin', { cookie: editor + '; c4c_campus=hill' })).status).toBe(403);
    } finally {
      await db.prepare('DELETE FROM campuses WHERE id = 88').run();
    }
  }));

  describe('a family list opened before a member was replaced', () => {
    // D1 gives the next member the freed id. PostgreSQL does not, so the id is set
    // here to exercise the same check on both.
    async function replace(db: AppDb, household: number, id: number, name: string) {
      await db.prepare("UPDATE household_members SET created_at = '2001-01-01 00:00:00' WHERE id = ?").bind(id).run();
      return async () => {
        await db.prepare('DELETE FROM household_members WHERE id = ?').bind(id).run();
        await db.prepare("INSERT INTO household_members (id, household_id, display_name, role) VALUES (?, ?, ?, 'child')")
          .bind(id, household, name).run();
      };
    }

    it('does not check in the new child from the old page', () => withDb(async db => {
      const event = await room(db);
      const oak = await family(db, 'Cedar', 2);
      const [stays, leaves] = oak.members;
      const swap = await replace(db, oak.household, leaves, 'Cedar New');
      const fields = form(await (await get(oak.url)).text(), 'value="checkin"');
      await swap();
      fields.set('event', String(event));
      for (const id of [stays, leaves]) fields.append('member', String(id));
      const html = await (await post(oak.url, fields.toString())).text();
      expect(receipt(html)).toBeTruthy();
      expect(html).toContain('Cedar 1');
      expect(html).not.toContain('Cedar New');
      expect(html).toContain('reopen the household page');
      expect(await visit(db, leaves)).toBeNull();
      await admit(oak.url, event, [leaves]);
    }));

    it('does not change the new member from the old family pages', () => withDb(async db => {
      const cookie = await admin();
      const household = (await db.prepare("INSERT INTO households (name) VALUES ('Admin Family') RETURNING id").first<{ id: number }>())!.id;
      await db.prepare(`INSERT INTO household_members (household_id, person_id, display_name, role, is_primary, is_owner)
        VALUES (?, 1, 'Admin', 'adult', 1, 1)`).bind(household).run();
      const id = (await db.prepare("INSERT INTO household_members (household_id, display_name, role) VALUES (?, 'Hazel', 'child') RETURNING id")
        .bind(household).first<{ id: number }>())!.id;
      const swap = await replace(db, household, id, 'Rowan');
      const member = `name="member_id" value="${id}"`;
      const pages = async () => [
        ['/en/profile', form(await (await get('/en/profile', { cookie })).text(), member, 'removeDependent')],
        ['/en/my/household', form(await (await get('/en/my/household', { cookie })).text(), member, 'updateProfile')],
        ['/admin/people/1', form(await (await get('/admin/people/1', { cookie })).text(), member, 'setMemberRole')],
        ['/admin/people/1', form(await (await get('/admin/people/1', { cookie })).text(), member, 'setPrimary')],
      ] as [string, URLSearchParams][];
      const row = () => db.prepare('SELECT display_name, role, is_primary FROM household_members WHERE id = ?').bind(id).first();
      const send = async ([path, fields]: [string, URLSearchParams]) => {
        fields.set('display_name', 'Changed');
        fields.set('dependent_role', 'adult');
        fields.set('role', 'adult');
        const response = await post(path, fields.toString(), { cookie });
        const next = response.headers.get('location');
        return { next, html: await (next ? await get(next, { cookie }) : response).text() };
      };
      try {
        const old = await pages();
        await swap();
        const before = await row();
        expect(before).toMatchObject({ display_name: 'Rowan', role: 'child', is_primary: 0 });
        const primary = () => db.prepare('SELECT id FROM household_members WHERE household_id = ? AND is_primary = 1').bind(household).all();
        const contact = await primary();
        for (const request of old) {
          const { next, html } = await send(request);
          expect(html, request[1].toString()).toContain(CHANGED);
          expect(next ?? '').not.toMatch(/saved|household=1|ok=/);
          expect(await row(), request[1].toString()).toEqual(before);
        }
        expect((await primary()).results).toEqual(contact.results);
        const admins = await db.prepare('SELECT id FROM household_members WHERE household_id = ? AND person_id = 1')
          .bind(household).first<{ id: number }>();
        const verified = { cookie: await session(1, 'admin@example.com', true) };
        const owner = () => db.prepare('SELECT is_owner FROM household_members WHERE id = ?').bind(admins!.id).first('is_owner');
        const demote = form(await (await get('/admin/people/1', verified)).text(), `name="member_id" value="${admins!.id}"`, 'unsetOwner');
        const stale = new URLSearchParams(demote);
        stale.set('member_created', '2001-01-01 00:00:00');
        const refused = await post('/admin/people/1', stale.toString(), verified);
        expect(refused.status).toBe(200);
        expect(await refused.text()).toContain(CHANGED);
        expect(await owner()).toBe(1);
        expect((await post('/admin/people/1', demote.toString(), verified)).headers.get('location')).toBe('/admin/people/1?saved=1');
        expect(await owner()).toBe(0);
        // The second click changes nothing, so nothing is reported as saved.
        expect((await post('/admin/people/1', demote.toString(), verified)).headers.get('location')).toBe('/admin/people/1');
        await db.prepare('UPDATE household_members SET is_owner = 1 WHERE id = ?').bind(admins!.id).run();
        // Current pages still work.
        const [remove, update, role] = await pages();
        await send(role);
        expect(await row()).toMatchObject({ role: 'adult' });
        expect((await send(update)).next).toBe('/en/my/household?ok=profile');
        expect(await row()).toMatchObject({ display_name: 'Changed' });
        // Nobody becomes an owner twice, and the page does not claim to have saved it.
        const promote = form(await (await get('/en/my/household', { cookie })).text(), 'updateProfile');
        promote.set('_action', 'setOwner');
        promote.set('member_id', String(admins!.id));
        promote.set('member_created', demote.get('member_created')!);
        expect((await send(['/en/my/household', promote])).next).toBe('/en/my/household');
        expect((await send(remove)).next).toBe('/en/profile?household=1');
        expect(await row()).toBeNull();
        for (const gone of [remove, update]) expect((await send(gone)).html).toContain(CHANGED);
      } finally {
        await db.prepare('DELETE FROM household_members WHERE household_id = ?').bind(household).run();
        await db.prepare('DELETE FROM households WHERE id = ?').bind(household).run();
      }
    }), 20_000);
  });

  it('links back to the start when the kiosk cannot finish', () => withDb(async db => {
    const start = `${KIOSK}?lang=zh&amp;campus=main`;
    await db.prepare('ALTER TABLE checkin_events RENAME TO paused_events').run();
    try {
      for (const path of [KIOSK, KIOSK + '/household/2']) {
        const response = await get(path + '?lang=zh&campus=main&q=%22%3E%3Cb%3E');
        expect(response.status).toBe(500);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(response.headers.get('cache-control')).toContain('no-store');
        const html = await response.text();
        expect(html).toContain('请向同工求助。');
        expect(html).toContain(`href="${start}"`);
        expect(html).toContain('返回首页');
        expect(html).not.toContain('<b>');
      }
    } finally {
      await db.prepare('ALTER TABLE paused_events RENAME TO checkin_events').run();
    }
    expect((await get(start.replace('&amp;', '&'))).status).toBe(200);
  }));
}
