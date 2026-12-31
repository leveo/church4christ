import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { openDb } from '../../src/lib/dbProvider';
import { createRespondToken, sha256Hex } from '../../src/lib/auth';
import { createAttendanceToken } from '../../src/lib/groupAttendance';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

async function session(id: number, email: string) {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return { cookie: `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 })}; c4c_campus=main` };
}

it('uses current newcomer duties throughout a staff session', async () => {
  const { db, end } = openDb(env);
  try {
    await db.prepare(`INSERT INTO people (id,first_name,last_name,display_name,email,role,super_admin,admin_areas)
      VALUES (70,'Sam','Staff','Sam Staff','sam@example.test','member',0,'newcomers')`).run();
    const staff = await session(70, 'sam@example.test');
    const create = () => post('/admin/newcomers/new', new URLSearchParams({
      name: 'River Guest', phone: '+1 312 555 0123', locale: 'en',
      visit_date: '2026-08-12', contact_consent: 'false',
    }).toString(), staff);
    const count = () => db.prepare("SELECT COUNT(*) AS n FROM newcomer_submissions WHERE name='River Guest'").first('n');
    expect((await create()).status).toBe(303);
    expect(await count()).toBe(1);
    expect(await (await get('/admin/newcomers', staff)).text()).toContain('River Guest');
    await db.prepare("UPDATE people SET admin_areas='' WHERE id=70").run();
    await db.prepare("UPDATE campus_memberships SET admin_areas='' WHERE person_id=70").run();
    expect.soft((await get('/admin/newcomers', staff)).status).toBe(403);
    expect((await create()).status).toBe(403);
    expect(await count()).toBe(1);
  } finally {
    await end();
  }
});

it('uses current mission duties when saving a trip from an open editor', async () => {
  const { db, end } = openDb(env);
  const grant = (areas: string) => db.batch([
    db.prepare('UPDATE people SET admin_areas=? WHERE id=11').bind(areas),
    db.prepare('UPDATE campus_memberships SET admin_areas=? WHERE person_id=11').bind(areas),
  ]);
  try {
    await grant('groups,events,missions');
    const staff = await session(11, 'lydia.kwan@example.com');
    const edit = (title: string) => post('/admin/missions/1', new URLSearchParams({
      slug: 'coastal-clinic', status: 'published', year: '2026', title_en: title,
    }).toString(), staff);
    const title = () => db.prepare("SELECT title FROM mission_trip_i18n WHERE trip_id=1 AND locale='en'").first('title');
    expect((await edit('Harbor clinic')).status).toBe(303);
    expect(await title()).toBe('Harbor clinic');
    expect(await (await get('/admin/missions/1', staff)).text()).toContain('Harbor clinic');
    await grant('groups,events');
    expect.soft((await edit('Second clinic')).status).toBe(403);
    expect((await get('/admin/missions/1', staff)).status).toBe(403);
    expect(await title()).toBe('Harbor clinic');
    expect(await (await get('/en/missions')).text()).toContain('Harbor clinic');
  } finally {
    await end();
  }
});

it('shows personal prayer entries on the author’s own tab', async () => {
  const { db, end } = openDb(env);
  try {
    const author = await session(9, 'esther.lin@example.com');
    const path = '/en/my/prayer?tab=mine';
    const body = 'River prayer entry';
    expect((await post('/en/my/prayer', new URLSearchParams({
      _action: 'post', scope: 'private', body, tab: 'mine',
    }).toString(), author)).status).toBe(303);
    expect(await db.prepare('SELECT scope,status FROM prayer_items WHERE body=?').bind(body).first())
      .toEqual({ scope: 'private', status: 'approved' });
    expect(await (await get(path, author)).text()).toContain(body);
    const pending = 'River request awaiting moderation';
    expect((await post('/en/my/prayer', new URLSearchParams({
      _action: 'post', scope: 'church', body: pending, tab: 'mine',
    }).toString(), author)).status).toBe(303);
    const queue = await get('/en/my/prayer?tab=pending', await session(1, 'admin@example.com'));
    expect(queue.status).toBe(200);
    const moderation = await queue.text();
    expect(moderation).toContain(pending);
    expect(moderation).not.toContain(body);
    for (const viewer of [await session(8, 'ben.wu@example.com'), await session(1, 'admin@example.com')]) {
      const church = await get('/en/my/prayer?tab=church', viewer);
      expect(church.status).toBe(200);
      const feed = await church.text();
      expect(feed).toContain('Please pray that our church welcomes new neighbors');
      expect.soft(feed).not.toContain(body);
      const page = await get(path, viewer);
      expect(page.status).toBe(200);
      expect(await page.text()).not.toContain(body);
    }
  } finally {
    await end();
  }
});

it('handles corrections during the attendance link lifetime', async () => {
  const { db, end } = openDb(env);
  try {
    const raw = await createAttendanceToken(db, 1, 8);
    const path = `/attendance/${raw}`;
    const save = (member: number) => post(path, `token=${raw}&member=${member}`);
    const present = () => db.prepare('SELECT present FROM group_attendance WHERE occurrence_id=1 AND member_id=1').first('present');
    expect(await (await get(path)).text()).toContain('Mark Liu');
    expect((await save(2)).status).toBe(303);
    expect(await present()).toBe(0);
    expect((await save(1)).status).toBe(303);
    expect(await present()).toBe(1);
    await db.prepare("UPDATE group_attendance_tokens SET expires_at='2001-01-01 00:00:00' WHERE token_hash=?")
      .bind(await sha256Hex(raw)).run();
    const expired = await get(path);
    expect.soft(expired.status).toBe(404);
    expect.soft(await expired.text()).not.toContain('Mark Liu');
    expect((await save(2)).status).toBe(404);
    expect(await present()).toBe(1);
  } finally {
    await end();
  }
});

it('records a response once within the invitation window', async () => {
  const { db, end } = openDb(env);
  try {
    await db.batch([
      db.prepare("INSERT INTO plans (id, service_type_id, plan_date) VALUES (9001, 1, '2999-01-01')"),
      db.prepare('INSERT INTO teams (id, ministry_id) VALUES (9001, NULL)'),
      db.prepare('INSERT INTO positions (id, team_id) VALUES (9001, 9001)'),
      db.prepare('INSERT INTO plan_positions (plan_id, position_id, needed, open_signup) VALUES (9001, 9001, 1, 0)'),
      db.prepare("INSERT INTO roster_assignments (id,plan_id,position_id,person_id,status) VALUES (9001,9001,9001,3,'U')"),
    ]);
    const { raw } = await createRespondToken(db, 3, 9001);
    const open = async (token: string) => (await get(`/respond/${token}`)).text();
    expect(await open(raw)).toContain('value="decline"');
    const status = () => db.prepare('SELECT status FROM roster_assignments WHERE id=9001').first('status');
    const first = await createRespondToken(db, 3, 9001);
    await post(`/respond/${first.raw}`, 'action=decline');
    expect(await status()).toBe('D');
    expect(await (await post(`/respond/${raw}`, 'action=accept')).text()).toContain('Your acceptance has been recorded');
    expect(await status()).toBe('C');
    const expired = await createRespondToken(db, 3, 9001);
    expect(await open(expired.raw)).toContain('value="decline"');
    await db.prepare("UPDATE tokens SET expires_at='2001-01-01 00:00:00' WHERE token_hash=?")
      .bind(await sha256Hex(expired.raw)).run();
    for (const token of [raw, expired.raw]) {
      const page = await open(token);
      expect.soft(page).toContain('This link is no longer valid');
      expect.soft(page).not.toContain('value="decline"');
      expect.soft(await (await post(`/respond/${token}`, 'action=decline')).text()).toContain('This link is no longer valid');
      expect.soft(await status()).toBe('C');
    }
  } finally {
    await end();
  }
});

it('preserves task state after workflow cancellation', async () => {
  const { db, end } = openDb(env);
  try {
    const admin = await session(1, 'admin@example.com');
    const member = await session(8, 'ben.wu@example.com');
    expect((await post('/admin/workflows',
      'action=template&name=River&trigger=manual&enabled=on&step_title=River+contact&step_days=0', admin)).status).toBe(303);
    const template = await db.prepare("SELECT id FROM workflow_templates WHERE name='River'").first('id');
    expect((await post('/admin/workflows', new URLSearchParams({
      action: 'start', template_id: String(template), person_id: '8', assignee_id: '8',
      request_key: crypto.randomUUID(), start_at: '2026-09-16T15:00',
    }).toString(), admin)).status).toBe(303);
    const task = await db.prepare("SELECT id,run_id FROM workflow_tasks WHERE title='River contact'")
      .first<{ id: string; run_id: string }>();
    const save = (notes: string) => post('/en/my/workflows?campus=main', new URLSearchParams({
      action: 'task', task_id: task!.id, status: 'in_progress', notes,
    }).toString(), member);
    const row = () => db.prepare('SELECT status,notes FROM workflow_tasks WHERE id=?').bind(task!.id).first();
    expect((await save('Called')).status).toBe(303);
    expect(await row()).toEqual({ status: 'in_progress', notes: 'Called' });
    expect((await post('/admin/workflows', `action=cancel&confirm_cancel=on&run_id=${task!.run_id}`, admin)).status).toBe(303);
    expect(await row()).toEqual({ status: 'cancelled', notes: 'Called' });
    const response = await save('Called again');
    expect(await response.text()).toContain('Unable to update this task');
    expect(await row()).toEqual({ status: 'cancelled', notes: 'Called' });
  } finally {
    await end();
  }
});
