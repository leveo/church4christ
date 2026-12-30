// Follow-up cases for children's check-in, run against the built worker on D1
// (test/e2e) and PostgreSQL (test/e2e-pg). Forms are read from the rendered
// page, the way a browser submits them, so an old page can be replayed later.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { todayInTz } from '../../src/lib/dates';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const KIOSK = '/kiosk/devkiosk1234567890abcdef12345678';
const TODAY = '/admin/children?tab=today';
const RECORDED = 'This pickup has already been recorded.';
const WRONG = 'That code does not match';
const STAFF = 'Please ask a staff member for help';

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
    const pickup = async (url: string, id: number, code: string, address: string) =>
      (await post(url, `action=checkout&checkinId=${id}&code=${code}`, from(address))).text();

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
        expect(await page.text()).toContain('Willow One');
      }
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
        await post(path, fields.toString(), { cookie });
      };
      try {
        const old = await pages();
        await swap();
        const before = await row();
        expect(before).toMatchObject({ display_name: 'Rowan', role: 'child', is_primary: 0 });
        const primary = () => db.prepare('SELECT id FROM household_members WHERE household_id = ? AND is_primary = 1').bind(household).all();
        const contact = await primary();
        for (const request of old) {
          await send(request);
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
        expect((await post('/admin/people/1', stale.toString(), verified)).status).toBe(200);
        expect(await owner()).toBe(1);
        expect((await post('/admin/people/1', demote.toString(), verified)).status).toBe(303);
        expect(await owner()).toBe(0);
        await db.prepare('UPDATE household_members SET is_owner = 1 WHERE id = ?').bind(admins!.id).run();
        // Current pages still work.
        const [remove, update, role] = await pages();
        await send(role);
        expect(await row()).toMatchObject({ role: 'adult' });
        await send(update);
        expect(await row()).toMatchObject({ display_name: 'Changed' });
        await send(remove);
        expect(await row()).toBeNull();
      } finally {
        await db.prepare('DELETE FROM household_members WHERE household_id = ?').bind(household).run();
        await db.prepare('DELETE FROM households WHERE id = ?').bind(household).run();
      }
    }));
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
