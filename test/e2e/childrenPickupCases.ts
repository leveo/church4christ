// Children's check-in with and without pickup recording, run against the built
// worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg).
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPersonFlags } from '../../src/lib/adminDb';
import type { AppDb } from '../../src/lib/appDb';
import { upsertCampusMembership } from '../../src/lib/campusDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { addDays, formatDate, todayInTz, toUtcSql } from '../../src/lib/dates';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { listServiceAttendanceReport } from '../../src/lib/serviceAttendanceDb';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const KIOSK = '/kiosk/devkiosk1234567890abcdef12345678';
const TODAY = '/admin/children?tab=today';
const SETTINGS = '/admin/children?tab=kiosk';
const OFF = 'Pickup is not recorded here. Nothing was changed.';
const NO_CODE = 'This church does not use pickup codes.';
const YESTERDAY = 'Checked in yesterday, not checked out';
const UNUSED = 'Pickup codes not used yet';
const PRESENT = 'Already checked in.';

async function withDb(run: (db: AppDb) => Promise<void>) {
  const opened = openDb(env as unknown as DbEnv);
  try {
    await run(opened.db);
  } finally {
    await opened.end();
  }
}

async function session(id: number, email: string): Promise<string> {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 })}`;
}
const admin = () => session(1, 'admin@example.com');
const page = async (path: string, headers?: Record<string, string>) => {
  const response = await get(path, headers);
  expect(response.status, path).toBe(200);
  return response.text();
};

const stored = (db: AppDb) => db.prepare("SELECT value FROM settings WHERE key = 'children.record_pickup'").first('value');
/** Use the setting form the way an administrator does, confirming when asked. */
async function record(on: boolean) {
  const headers = { cookie: await admin() };
  const saved = await post(SETTINGS, `action=record-pickup&pickup=${on ? 1 : 0}&confirm=1`, headers);
  expect(saved.status).toBe(303);
  expect(saved.headers.get('location')).toContain('saved=1');
}

/** Hidden fields of the check-in form, as a browser would send them. */
function fields(html: string, event: number, members: number[]): string {
  const form = [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)].map(match => match[0]).find(text => text.includes('value="checkin"'));
  expect(form).toBeTruthy();
  const data = new URLSearchParams();
  for (const [input] of form!.matchAll(/<input\b[^>]*type="hidden"[^>]*>/g)) {
    data.append(input.match(/name="([^"]*)"/)![1], input.match(/value="([^"]*)"/)?.[1] ?? '');
  }
  data.set('event', String(event));
  for (const id of members) data.append('member', String(id));
  return data.toString();
}
const receipt = (html: string) => html.match(/<p class="kiosk-pickup-code[^"]*">([^<]+)<\/p>/)?.[1];

async function family(db: AppDb, name: string, children = 1) {
  const household = (await db.prepare('INSERT INTO households (name) VALUES (?) RETURNING id').bind(name).first<{ id: number }>())!.id;
  const members: number[] = [];
  for (let i = 1; i <= children; i++) {
    members.push((await db.prepare("INSERT INTO household_members (household_id, display_name, role) VALUES (?, ?, 'child') RETURNING id")
      .bind(household, `${name} ${i}`).first<{ id: number }>())!.id);
  }
  return { household, members, url: `${KIOSK}/household/${household}` };
}
const room = async (db: AppDb, name: string) =>
  (await db.prepare('INSERT INTO checkin_events (name) VALUES (?) RETURNING id').bind(name).first<{ id: number }>())!.id;
const visits = async (db: AppDb, member: number) => (await db
  .prepare('SELECT id, event_id, security_code, checked_out_at FROM checkins WHERE household_member_id = ? ORDER BY id')
  .bind(member).all<{ id: number; event_id: number; security_code: string; checked_out_at: string | null }>()).results;
async function admit(url: string, event: number, members: number[]) {
  return (await post(url, fields(await page(url), event, members))).text();
}
/** Move a visit to yesterday, as if midnight had passed since. */
const overnight = (db: AppDb, id: number, hoursAgo: number) => db
  .prepare('UPDATE checkins SET checkin_date = ?, checked_in_at = ? WHERE id = ?')
  .bind(addDays(todayInTz(), -1), toUtcSql(new Date(Date.now() - hoursAgo * 3_600_000)), id).run();
/** The part of Today that belongs to one heading. */
const section = (html: string, heading: string) => html.split(heading)[1]?.split('</section>')[0] ?? '';

export function childrenPickupCases() {
  // The sample data has open visits and attendance on the last Sunday, which can be yesterday or today.
  beforeEach(() => withDb(async db => {
    await db.prepare('DELETE FROM checkins WHERE checkin_date >= ?').bind(addDays(todayInTz(), -1)).run();
    await db.prepare('DELETE FROM service_attendance WHERE attendance_date = ?').bind(todayInTz()).run();
  }));
  afterEach(() => withDb(async db => {
    await db.prepare("DELETE FROM settings WHERE key IN ('children.record_pickup', 'children.pickup_since')").run();
    await db.prepare("DELETE FROM checkins WHERE child_name LIKE 'Kit %'").run();
  }));

  describe('the pickup setting', () => {
    it('is on by default and only administrators can change it', () => withDb(async db => {
      const cookie = await admin();
      const html = await page(SETTINGS, { cookie });
      expect(html).toMatch(/<input[^>]*name="pickup" value="1"[^>]*checked/);
      expect(html).toContain('This website does not check who collects a child: your church hands children over in its own way.');
      const change = 'action=record-pickup&pickup=0&confirm=1';
      expect((await post(SETTINGS, change, { cookie: await session(2, 'pastor.david@example.com') })).status).toBe(403);
      expect((await post(SETTINGS, change)).status).toBe(403);
      expect(await stored(db)).toBeNull();
      // A value the form does not offer changes nothing.
      for (const value of ['', '&pickup=', '&pickup=2', '&pickup=off']) {
        await post(SETTINGS, 'action=record-pickup&confirm=1' + value, { cookie });
      }
      expect(await stored(db)).toBeNull();
      // Saving the current choice is not reported as a change.
      const same = async (value: number) => (await post(SETTINGS, `action=record-pickup&pickup=${value}`, { cookie })).headers.get('location');
      expect(await same(1)).toBe('/admin/children?tab=kiosk#children-pickup');
      expect(await stored(db)).toBeNull();
      await record(false);
      expect(await stored(db)).toBe('0');
      expect(await same(0)).toBe('/admin/children?tab=kiosk#children-pickup');
      expect(await page(SETTINGS, { cookie })).toMatch(/<input[^>]*name="pickup" value="0"[^>]*checked/);
    }));

    it('covers every campus', () => withDb(async db => {
      try {
        await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (86, 'dale', 'Dale')").run();
        await db.prepare("INSERT INTO campus_settings (campus_id, key, value) VALUES (86, 'children.kiosk_token', 'dalekiosk86')").run();
        const cookie = `${await admin()}; c4c_campus=dale`;
        // Codes given out at another campus are asked about as well.
        const oak = await family(db, 'Kit Main');
        expect(receipt(await admit(oak.url, await room(db, 'Kit Main Room'), oak.members))).toBeTruthy();
        expect((await post(SETTINGS, 'action=record-pickup&pickup=0', { cookie })).headers.get('location')).toContain('codes=1');
        expect(await stored(db)).toBeNull();
        expect((await post(SETTINGS, 'action=record-pickup&pickup=0&confirm=1', { cookie })).status).toBe(303);
        expect(await stored(db)).toBe('0');
        for (const path of [KIOSK + '?campus=main', '/kiosk/dalekiosk86?campus=dale']) {
          expect(await page(path)).not.toContain('pickup code');
        }
        // It can be changed while no single campus is chosen.
        const all = { cookie: `${await admin()}; c4c_campus=all` };
        expect(await page(SETTINGS, all)).toContain('id="children-pickup"');
        expect((await post(SETTINGS, 'action=record-pickup&pickup=1', all)).status).toBe(303);
        expect(await stored(db)).toBe('1');
      } finally {
        await db.prepare('DELETE FROM campus_settings WHERE campus_id = 86').run();
        await db.prepare('DELETE FROM campuses WHERE id = 86').run();
      }
    }));

    it('is changed only by a super administrator when there are several campuses', () => withDb(async db => {
      const settings = async () => (await db.prepare("SELECT key, value FROM settings WHERE key IN ('children.record_pickup', 'children.pickup_since') ORDER BY key").all<{ key: string; value: string }>()).results;
      const change = (value: number, cookie: string) => post(SETTINGS, `action=record-pickup&pickup=${value}&confirm=1`, { cookie });
      const membership = { personId: 87, role: 'admin' as const, active: true, finance: false, adminAreas: ['children' as const] };
      try {
        await db.prepare(`INSERT INTO people (id, first_name, last_name, display_name, email, role)
          VALUES (87, 'Dale', 'Staff', 'Dale Staff', 'dale@example.test', 'admin')`).run();
        await setPersonFlags(db, 87, { role: 'admin', adminAreas: ['children'] });
        await upsertCampusMembership(db, { ...membership, campusId: 1 });
        const staff = await session(87, 'dale@example.test');
        // With one campus the children's administrator decides.
        expect(await page(SETTINGS, { cookie: staff })).toContain('name="pickup" value="0"');
        for (const value of [0, 1]) expect((await change(value, staff)).status).toBe(303);
        const before = await settings();
        expect(before.map(row => row.key)).toEqual(['children.pickup_since', 'children.record_pickup']);
        const oak = await family(db, 'Kit Dale');
        expect(receipt(await admit(oak.url, await room(db, 'Kit Dale Room'), oak.members))).toBeTruthy();
        expect(await page(SETTINGS + '&codes=1', { cookie: staff })).toContain('name="confirm"');

        await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (86, 'dale', 'Dale')").run();
        await upsertCampusMembership(db, { ...membership, campusId: 86 });
        for (const cookie of [staff, `${staff}; c4c_campus=dale`]) {
          const html = await page(SETTINGS, { cookie });
          expect(html).toContain('Only a super administrator can change this');
          expect(html).toMatch(/id="children-pickup"[\s\S]*Record pickup[\s\S]*<\/section>/);
          expect(html).not.toContain('Check-in only');
          expect(html).not.toContain('name="pickup"');
          // The question about unused codes is only for somebody who can answer it.
          expect(await page(SETTINGS + '&codes=1', { cookie })).not.toContain('name="confirm"');
          for (const value of [0, 1]) expect((await change(value, cookie)).status).toBe(403);
          expect((await post(SETTINGS, 'action=record-pickup&pickup=0', { cookie })).status).toBe(403);
          expect(await settings()).toEqual(before);
        }
        // They see the choice a super administrator made, also from within one campus.
        expect((await change(0, `${await admin()}; c4c_campus=dale`)).status).toBe(303);
        const off = await settings();
        expect(await page(SETTINGS, { cookie: staff })).toContain('Check-in only');
        expect((await change(1, staff)).status).toBe(403);
        expect(await settings()).toEqual(off);
        // A campus that was switched off has no kiosk, so one campus is left.
        await db.prepare('UPDATE campuses SET active = 0 WHERE id = 86').run();
        expect((await change(1, staff)).status).toBe(303);
        expect(await stored(db)).toBe('1');
      } finally {
        await db.prepare('DELETE FROM campus_memberships WHERE person_id = 87').run();
        await db.prepare('DELETE FROM people WHERE id = 87').run();
        await db.prepare('DELETE FROM campuses WHERE id = 86').run();
      }
    }));
  });

  describe('without pickup recording', () => {
    it('checks a child in to every event and never asks for a pickup', () => withDb(async db => {
      const [morning, evening] = [await room(db, 'Kit Morning'), await room(db, 'Kit Evening')];
      const oak = await family(db, 'Kit Oak', 2);
      const [one, two] = oak.members;
      const cookie = await admin();
      await record(false);
      expect(await page(KIOSK)).not.toContain('pickup code');

      const old = fields(await page(oak.url), morning, [one]);
      const first = await (await post(oak.url, old)).text();
      expect(receipt(first)).toBeUndefined();
      expect(first).toMatch(/role="status"[\s\S]*Checked in[\s\S]*Kit Oak 1[\s\S]*Kit Morning/);
      expect(first).toContain(NO_CODE);
      expect(first).not.toContain('value="checkout"');
      // The same request again shows the same page and adds nothing.
      expect(await (await post(oak.url, old)).text()).toBe(first);
      expect(await visits(db, one)).toHaveLength(1);
      // A page that named someone else under this id is not confirmed.
      const replaced = new URLSearchParams(old);
      replaced.set(`child-${one}`, '2001-01-01 00:00:00');
      const refused = await (await post(oak.url, replaced.toString())).text();
      expect(refused).not.toContain(NO_CODE);
      expect(refused).toContain('reopen the household page');

      // The next event works without closing the first one, together with a sibling.
      const picker = await page(oak.url);
      expect(picker).toContain('Checked in: Kit Morning');
      expect(picker).not.toContain('value="checkout"');
      expect(picker).not.toContain('pickup code');
      const second = await admit(oak.url, evening, [one, two]);
      expect(second).toMatch(/Kit Oak 1, Kit Oak 2[\s\S]*Kit Evening/);
      expect(second).not.toContain('role="alert"');
      expect((await visits(db, one)).map(row => [row.event_id, row.security_code])).toEqual([[morning, ''], [evening, '']]);

      // Staff see who checked in and nothing about pickup.
      const today = await page(TODAY, { cookie });
      expect(today.match(/<td[^>]*>Kit (Morning|Evening)/g)).toHaveLength(3);
      for (const text of [YESTERDAY, UNUSED, 'value="checkout"', 'Checked out', 'Pickup code', 'pickup']) expect(today).not.toContain(text);
      await overnight(db, (await visits(db, one))[0].id, 3);
      expect(await page(TODAY, { cookie })).not.toContain(YESTERDAY);
      expect(await admit(oak.url, morning, [one])).toContain(NO_CODE);
      expect(await visits(db, one)).toHaveLength(3);
    }));

    it('counts both services in the attendance report', () => withDb(async db => {
      const [morning, evening] = [await room(db, 'Kit Early'), await room(db, 'Kit Late')];
      const oak = await family(db, 'Kit Ivy');
      const today = todayInTz();
      const { results: types } = await db.prepare('SELECT id FROM service_types ORDER BY id LIMIT 2').all<{ id: number }>();
      const saved = (await db.prepare('SELECT * FROM service_attendance WHERE attendance_date = ?').bind(today).all()).results;
      expect(saved).toEqual([]);
      try {
        for (const [i, event] of [morning, evening].entries()) {
          await db.prepare(`INSERT INTO service_type_checkin_events (service_type_id, checkin_event_id, starts_on, created_by_person_id)
            VALUES (?, ?, ?, 1)`).bind(types[i].id, event, today).run();
          await db.prepare(`INSERT INTO service_attendance (service_type_id, attendance_date, adult_count, recorded_by_person_id, updated_by_person_id)
            VALUES (?, ?, 5, 1, 1)`).bind(types[i].id, today).run();
        }
        await record(false);
        for (const event of [morning, evening]) await admit(oak.url, event, oak.members);
        const report = await listServiceAttendanceReport(scopeDatabase(db, 1), 'en', { from: today, to: today });
        expect(types.map(type => report.find(row => row.serviceTypeId === type.id)?.childCount)).toEqual([1, 1]);
      } finally {
        // The links are append-only, so they stay with their two events.
        await db.prepare('DELETE FROM service_attendance WHERE attendance_date = ?').bind(today).run();
      }
    }));
  });

  describe('changing the setting while children are checked in', () => {
    it('asks first, then keeps given-out codes visible to staff', () => withDb(async db => {
      const event = await room(db, 'Kit Room');
      const oak = await family(db, 'Kit Elm');
      const cookie = await admin();
      const code = receipt(await admit(oak.url, event, oak.members))!;
      const [visit] = await visits(db, oak.members[0]);
      const staffForm = `action=checkout&checkinId=${visit.id}&visitCode=${code}&visitTime=`
        + encodeURIComponent((await db.prepare('SELECT checked_in_at FROM checkins WHERE id = ?').bind(visit.id).first<string>('checked_in_at'))!);

      // Without the confirmation the setting stays on and the page says why.
      const asked = await post(SETTINGS, 'action=record-pickup&pickup=0', { cookie });
      expect(asked.status).toBe(303);
      expect(await stored(db)).toBeNull();
      const warning = await page(asked.headers.get('location')!.split('#')[0], { cookie });
      expect(warning).toMatch(/role="alert"[\s\S]*not used yet: \d+[\s\S]*name="confirm" value="1"/);
      await record(false);

      // Old pickup requests get one calm answer, whatever the code, and change nothing.
      const pickup = async (value: string) => {
        const response = await post(oak.url, `action=checkout&checkinId=${visit.id}&code=${value}`);
        expect(response.status).toBe(200);
        return response.text();
      };
      const answer = await pickup(code);
      expect(answer).toContain(OFF);
      expect(answer).toContain('Please ask a staff member for help.');
      expect(answer).not.toContain('role="alert"');
      for (const value of ['AAAA', '', code]) expect(await pickup(value)).toBe(answer);
      const refused = await post(TODAY, staffForm, { cookie });
      expect(await page(refused.headers.get('location')!, { cookie })).toContain(OFF);
      expect(await visits(db, oak.members[0])).toEqual([visit]);

      // Staff can still look the code up. The list of the day itself has no codes.
      const today = await page(TODAY, { cookie });
      expect(section(today, UNUSED)).toContain(code);
      expect(today.split('</section>').slice(1).join('')).not.toContain(code);
      expect(today).not.toContain('value="checkout"');
      // The open visit does not keep the child from the next event.
      const next = await room(db, 'Kit Next');
      expect(await admit(oak.url, next, oak.members)).toContain(NO_CODE);

      // After midnight it is still a code to compare, named with its day, and there is nothing to check out.
      await overnight(db, visit.id, 3);
      const night = await page(TODAY, { cookie });
      expect(section(night, UNUSED).split(YESTERDAY)[1]).toContain(code);
      expect(night).not.toContain('value="checkout"');

      // After a short switch the family's code works again.
      await record(true);
      expect(await page(oak.url)).toContain('value="checkout"');
      await pickup(code);
      expect((await visits(db, oak.members[0]))[0].checked_out_at).toBeTruthy();
    }));

    it('shows a child who came back without a code as present', () => withDb(async db => {
      const event = await room(db, 'Kit Loft');
      const oak = await family(db, 'Kit Oat');
      const [member] = oak.members;
      const cookie = await admin();
      const early = fields(await page(oak.url), event, [member]);
      const code = receipt(await (await post(oak.url, early)).text())!;
      const [visit] = await visits(db, member);
      await post(oak.url, `action=checkout&checkinId=${visit.id}&code=${code}`);
      const [closed] = await visits(db, member);
      expect(closed.checked_out_at).toBeTruthy();
      await record(false);
      // A used code is nothing to compare any more.
      const today = await page(TODAY, { cookie });
      expect(today).toContain('Kit Oat 1');
      expect(today).not.toContain(code);
      expect(today).not.toContain(UNUSED);

      // A page from before the pickup starts nothing and confirms nothing.
      const refused = await (await post(oak.url, early)).text();
      expect(refused).toContain('reopen the household page');
      expect(refused).not.toContain(NO_CODE);
      expect(await visits(db, member)).toEqual([closed]);

      // Two devices show the household after the pickup, and both send the return.
      const picker = await page(oak.url);
      expect(picker).not.toContain('Checked in: Kit Loft');
      const devices = [fields(picker, event, [member]), fields(await page(oak.url), event, [member])];
      const answers = await Promise.all(devices.map(async form => (await post(oak.url, form)).text()));
      for (const answer of answers) {
        expect(answer).toMatch(/role="status"[\s\S]*Kit Oat 1[\s\S]*Kit Loft/);
        expect(answer).toContain(NO_CODE);
      }
      const present = [{ ...closed, security_code: '', checked_out_at: null }];
      expect(await visits(db, member)).toEqual(present);
      expect(await page(oak.url)).toContain('Checked in: Kit Loft');

      await record(true);
      const row = (await page(TODAY, { cookie })).match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*Kit Oat 1[\s\S]*?<\/tr>/)![0];
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(cell => cell[1].trim());
      expect(cells[3]).toBe('—');
      expect(cells[4]).toMatch(/^\d\d:\d\d$/);
      expect(cells[5]).toBe('—');
      // The pages from before change nothing now either.
      for (const form of [early, ...devices]) expect(await (await post(oak.url, form)).text()).toContain(PRESENT);
      expect(await visits(db, member)).toEqual(present);
    }));

    it('does not confirm an old page because of a visit to another event or day', () => withDb(async db => {
      const [event, other] = [await room(db, 'Kit Nook'), await room(db, 'Kit Yard')];
      const oak = await family(db, 'Kit Rye');
      const [member] = oak.members;
      const early = fields(await page(oak.url), event, [member]);
      const code = receipt(await (await post(oak.url, early)).text())!;
      const [visit] = await visits(db, member);
      await post(oak.url, `action=checkout&checkinId=${visit.id}&code=${code}`);
      await record(false);
      const refused = async () => {
        const before = await visits(db, member);
        const html = await (await post(oak.url, early)).text();
        expect(html).toContain('reopen the household page');
        expect(html).not.toContain(NO_CODE);
        expect(await visits(db, member)).toEqual(before);
      };
      // The child is at another event now.
      expect(await admit(oak.url, other, [member])).toContain(NO_CODE);
      await refused();
      // The child was at the same event late yesterday.
      const late = (await visits(db, member)).find(row => row.event_id === other)!;
      await overnight(db, late.id, 3);
      await db.prepare('UPDATE checkins SET event_id = ? WHERE id = ?').bind(event, late.id).run();
      await refused();
    }));

    it('keeps old visits for staff and their codes refused when it is turned on', () => withDb(async db => {
      const event = await room(db, 'Kit Hall');
      const [oak, elm, fig] = [await family(db, 'Kit Ash'), await family(db, 'Kit Bay'), await family(db, 'Kit Fig')];
      const cookie = await admin();
      // One visit with a code and one without, both left open yesterday.
      const code = receipt(await admit(oak.url, event, oak.members))!;
      const [old] = await visits(db, oak.members[0]);
      await overnight(db, old.id, 14);
      expect(section(await page(TODAY, { cookie }), YESTERDAY)).toContain('Kit Ash 1');
      // The third was left open earlier on the same day, more than twelve hours ago.
      await admit(fig.url, event, fig.members);
      await db.prepare('UPDATE checkins SET checked_in_at = ? WHERE household_member_id = ?')
        .bind(toUtcSql(new Date(Date.now() - 13 * 3_600_000)), fig.members[0]).run();
      expect(await page(fig.url)).toContain('value="checkout"');
      await record(false);
      // The kiosk refused the first code already. Staff see both visits and which day they are from.
      const off = section(await page(TODAY, { cookie }), UNUSED);
      expect(off).toContain('Kit Fig 1');
      expect(off.split(formatDate(addDays(todayInTz(), -1), 'en'))[1]).toContain('Kit Ash 1');
      expect(off).toContain(code);
      await admit(elm.url, event, elm.members);
      await overnight(db, (await visits(db, elm.members[0]))[0].id, 2);
      await record(true);
      const on = section(await page(TODAY, { cookie }), YESTERDAY);
      expect(on).toContain('Kit Ash 1');
      expect(on).not.toContain('Kit Bay 1');
      const pickup = `action=checkout&checkinId=${old.id}&code=${code}`;
      expect(await (await post(oak.url, pickup)).text()).toContain('Please ask a staff member');
      expect(await visits(db, oak.members[0])).toEqual([old]);
      expect(await page(fig.url)).not.toContain('value="checkout"');
      for (const kit of [oak, elm]) {
        expect(await page(kit.url)).not.toContain('value="checkout"');
        expect(receipt(await admit(kit.url, event, kit.members))).toBeTruthy();
      }
      // Staff finish yesterday's visit, and today's stays open.
      const form = [...on.matchAll(/<form\b[\s\S]*?<\/form>/g)].map(match => match[0])
        .find(text => text.includes(`name="checkinId" value="${old.id}"`))!;
      const data = new URLSearchParams([...form.matchAll(/name="([^"]*)" value="([^"]*)"/g)].map(match => [match[1], match[2]]));
      expect((await post(TODAY, data.toString(), { cookie })).headers.get('location')).toBe(TODAY);
      expect((await visits(db, oak.members[0])).map(row => !!row.checked_out_at)).toEqual([true, false]);
      // Switched off once more, the list still has the visit whose code the kiosk refuses for its age.
      await record(false);
      expect(section(await page(TODAY, { cookie }), UNUSED)).toContain('Kit Fig 1');
    }));

    it('leaves a check-in without a code as it is', () => withDb(async db => {
      const [event, next] = [await room(db, 'Kit Porch'), await room(db, 'Kit Yard')];
      const oak = await family(db, 'Kit Cob');
      const cookie = await admin();
      await record(false);
      await admit(oak.url, event, oak.members);
      const before = await visits(db, oak.members[0]);
      await record(true);
      const again = await admit(oak.url, event, oak.members);
      expect(receipt(again)).toBeUndefined();
      expect(again).toContain(PRESENT);
      // An empty code never counts as a match.
      await post(oak.url, `action=checkout&checkinId=${before[0].id}&code=`);
      expect(await visits(db, oak.members[0])).toEqual(before);
      const today = await page(TODAY, { cookie });
      expect(today).toContain('Kit Cob 1');
      expect(today).not.toContain(`name="checkinId" value="${before[0].id}"`);
      expect(receipt(await admit(oak.url, next, oak.members))).toBeTruthy();
    }));
  });

  describe('a visit that passes midnight', () => {
    it('is picked up at the kiosk within twelve hours, also when no event is open', () => withDb(async db => {
      const event = await room(db, 'Kit Night');
      const oak = await family(db, 'Kit Fir');
      const code = receipt(await admit(oak.url, event, oak.members))!;
      const [visit] = await visits(db, oak.members[0]);
      await overnight(db, visit.id, 11);
      // Still present, so there is no second check-in from an old or tampered page.
      const { created_at: created } = (await db.prepare('SELECT created_at FROM household_members WHERE id = ?')
        .bind(oak.members[0]).first<{ created_at: string }>())!;
      const second = await (await post(oak.url, new URLSearchParams({
        action: 'checkin', serviceDay: todayInTz(), event: String(event), member: String(oak.members[0]), [`child-${oak.members[0]}`]: created,
      }).toString())).text();
      expect(second).toContain(PRESENT);
      expect(await visits(db, oak.members[0])).toHaveLength(1);

      const { results: open } = await db.prepare('SELECT id FROM checkin_events WHERE active = 1').all<{ id: number }>();
      await db.prepare('UPDATE checkin_events SET active = 0').run();
      try {
        expect(await page(`${KIOSK}?q=Kit+Fir`)).toContain(`/household/${oak.household}?`);
        const html = await page(oak.url);
        expect(html).toContain(`name="checkinId" value="${visit.id}"`);
        const send = (value: string) => post(oak.url, `action=checkout&checkinId=${visit.id}&code=${value}`).then(response => response.text());
        expect(await send(code === 'AAAA' ? 'BBBB' : 'AAAA')).toContain('That code does not match');
        expect((await visits(db, oak.members[0]))[0].checked_out_at).toBeNull();
        await send(code);
        const closed = await visits(db, oak.members[0]);
        expect(closed[0].checked_out_at).toBeTruthy();
        const repeated = await send(code);
        expect(repeated).toContain('This pickup has already been recorded.');
        for (const value of ['AAAA', '']) expect(await send(value)).toBe(repeated);
        expect(await visits(db, oak.members[0])).toEqual(closed);
        await record(false);
        expect(await page(KIOSK)).not.toContain('id="kiosk-household-search"');
      } finally {
        for (const { id } of open) await db.prepare('UPDATE checkin_events SET active = 1 WHERE id = ?').bind(id).run();
      }
    }));

    it('is finished by staff after twelve hours and blocks nothing', () => withDb(async db => {
      const event = await room(db, 'Kit Late Room');
      const oak = await family(db, 'Kit Gum');
      const cookie = await admin();
      const code = receipt(await admit(oak.url, event, oak.members))!;
      const [visit] = await visits(db, oak.members[0]);
      await overnight(db, visit.id, 13);
      expect(await (await post(oak.url, `action=checkout&checkinId=${visit.id}&code=${code}`)).text()).toContain('Please ask a staff member');
      expect((await visits(db, oak.members[0]))[0].checked_out_at).toBeNull();
      // Returning to the same event keeps both visits apart on the kiosk and on Today.
      const fresh = receipt(await admit(oak.url, event, oak.members));
      expect(fresh).toBeTruthy();
      const html = section(await page(TODAY, { cookie }), YESTERDAY);
      expect(html).toContain('Kit Gum 1');
      // The heading of the day stands right above its own list, not above yesterday's.
      const whole = await page(TODAY, { cookie });
      expect(whole.indexOf('id="children-today-heading"')).toBeGreaterThan(whole.indexOf(YESTERDAY));
      const form = [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)].map(match => match[0])
        .find(text => text.includes(`name="checkinId" value="${visit.id}"`))!;
      const data = new URLSearchParams([...form.matchAll(/name="([^"]*)" value="([^"]*)"/g)].map(match => [match[1], match[2]]));
      expect((await post(TODAY, data.toString(), { cookie })).headers.get('location')).toBe(TODAY);
      const after = await visits(db, oak.members[0]);
      expect(after.map(row => !!row.checked_out_at)).toEqual([true, false]);
      expect(await page(TODAY, { cookie })).not.toContain(YESTERDAY);
    }));

    it('lets the child return to the same event the next day', () => withDb(async db => {
      const event = await room(db, 'Kit Barn');
      const oak = await family(db, 'Kit Yew');
      const first = receipt(await admit(oak.url, event, oak.members))!;
      const [visit] = await visits(db, oak.members[0]);
      await overnight(db, visit.id, 5);
      await post(oak.url, `action=checkout&checkinId=${visit.id}&code=${first}`);
      // Two visits to one event are listed now. The second return names the later one.
      const second = receipt(await admit(oak.url, event, oak.members))!;
      expect(second).toBeTruthy();
      const later = (await visits(db, oak.members[0]))[1];
      await post(oak.url, `action=checkout&checkinId=${later.id}&code=${second}`);
      expect(receipt(await admit(oak.url, event, oak.members))).toBeTruthy();
      expect(await visits(db, oak.members[0])).toHaveLength(2);
    }));
  });
}
