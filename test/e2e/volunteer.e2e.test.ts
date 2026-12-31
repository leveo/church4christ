// Volunteer-facing e2e against the BUILT worker (SELF.fetch): /my access +
// accept flow, the public token iCal feed, the public apply flow (signed-out
// person upsert + magic-link token + pending-unique + honeypot), and the
// profile self-update privilege strip. Session cookies are minted with the pure
// session lib for seeded people (session_epoch 0) — no mail round-trip.
//
// Seed anchors (seed/dev-seed.sql): person 5 (mark.liu, Worship Team member)
// holds the only pending 'U' assignment (plan 1, Vocalist, the first upcoming
// Sunday = sunday(0)); person 3 (sarah) has a confirmed assignment on the same
// plan. Plan/bulletin dates are relative (see seed header), so date assertions
// use the sunday() helper rather than a pinned calendar date.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { get, icalDate, ORIGIN, post, sunday, send, submitFrom } from './helpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { uploadKey } from '../../src/lib/upload';
import { beginTeamApplicationIntent } from '../../src/lib/identityBusinessIntent';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
// Minimal 1x1 PNG. Keep this as a fresh Uint8Array so uploadKey hashes exactly
// the bytes sent in the multipart upload.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngBytes = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));

async function sessionCookie(id: number, email: string): Promise<string> {
  const jwt = await mintSession(SECRET, { id, email, sessionEpoch: 0 });
  return `${SESSION_COOKIE}=${jwt}`;
}

describe('/en/my (authed)', () => {
  it('anonymous GET → 303 to signin', async () => {
    const res = await get('/en/my');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('/signin');
  });

  it('a member sees their pending request and accepting flips it to C', async () => {
    const cookie = await sessionCookie(5, 'mark.liu@example.com');
    const page = await get('/en/my', { cookie });
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('Vocalist'); // the pending panel row
    expect(body).toContain('Awaiting your response');

    const pending = await env.DB
      .prepare(`SELECT id FROM roster_assignments WHERE person_id = 5 AND status = 'U' AND deleted_at IS NULL`)
      .first<{ id: number }>();
    expect(pending).not.toBeNull();

    const res = await post('/en/my', `_action=accept&assignment_id=${pending!.id}`, { cookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/my');

    const after = await env.DB
      .prepare(`SELECT status FROM roster_assignments WHERE id = ?`)
      .bind(pending!.id)
      .first<{ status: string }>();
    expect(after?.status).toBe('C');
  });

  it("cannot respond to someone else's assignment (no-op)", async () => {
    const cookie = await sessionCookie(5, 'mark.liu@example.com');
    // Assignment 1 belongs to person 3 (sarah), status C in the seed.
    const res = await post('/en/my', `_action=decline&assignment_id=1&reason=nope`, { cookie });
    expect(res.status).toBe(303);
    const row = await env.DB
      .prepare(`SELECT status, person_id FROM roster_assignments WHERE id = 1`)
      .first<{ status: string; person_id: number }>();
    expect(row).toMatchObject({ status: 'C', person_id: 3 });
  });
});

describe('/cal/[token].ics (public token feed)', () => {
  const TOKEN = '00e2e000000000000000000000000e2e';

  it('serves text/calendar with the person’s VEVENTs for a valid token', async () => {
    await env.DB.prepare(`UPDATE people SET calendar_token = ? WHERE id = 3`).bind(TOKEN).run();
    const res = await get(`/cal/${TOKEN}.ics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    const ics = await res.text();
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('BEGIN:VEVENT');
    expect(ics).toContain('X-WR-CALNAME:Church4Christ Serve — ');
    // UID host derives from APP_ORIGIN (https://church.example in e2e vars).
    expect(ics).toMatch(/UID:c4c-assignment-\d+@church\.example/);
    // Sarah's seeded assignment: Worship Leader on the English service (timed).
    expect(ics).toContain('SUMMARY:Worship Leader — Sunday Worship (English)');
    expect(ics).toContain(`DTSTART:${icalDate(0)}T093000`);
    expect(ics).toContain('\r\n');
  });

  it('404s an unknown token and an inactive person', async () => {
    expect((await get('/cal/ffffffffffffffffffffffffffffffff.ics')).status).toBe(404);

    await env.DB.prepare(`UPDATE people SET calendar_token = ?, active = 0 WHERE id = 3`).bind(TOKEN).run();
    expect((await get(`/cal/${TOKEN}.ics`)).status).toBe(404);
  });
});

describe('/en/serve/apply (public)', () => {
  it('signed-out POST stages an exact intent and creates no person/application before OTP', async () => {
    const email = 'applicant.e2e@example.com';
    const intentId = crypto.randomUUID();
    const applicationsBefore = await env.DB.prepare('SELECT count(*) n FROM team_applications WHERE team_id=2').first<number>('n');
    const res = await submitFrom(
      await get('/en/serve/apply'),
      '/en/serve/apply',
      new URLSearchParams({ action: 'begin', intent_id: intentId, team_id: '2', name: 'New Applicant',
        email, phone: '+12125550100', message: 'hi' }).toString(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin');
    const freshBody = await res.text();
    expect(freshBody).toContain('name="code"');
    expect(freshBody).toContain('name="intent_id"');

    const person = await env.DB
      .prepare(`SELECT id FROM people WHERE email = ?`)
      .bind(email)
      .first<{ id: number }>();
    expect(person).toBeNull();
    expect(freshBody).toContain('six-digit code');
    expect(await env.DB.prepare('SELECT count(*) n FROM team_applications WHERE team_id=2').first<number>('n')).toBe(applicationsBefore);

    // ANTI-ENUMERATION: a retry remains byte-identical and still produces no
    // account, application, or login capability from a raw email.
    const dup = await post('/en/serve/apply', new URLSearchParams({ action: 'begin', intent_id: intentId,
      team_id: '2', name: 'New Applicant', email }).toString());
    expect(dup.status).toBe(200);
    expect(await dup.text()).toContain('six-digit code');

    expect(await env.DB.prepare(`SELECT count(*) n FROM people WHERE email=?1`).bind(email).first<number>('n')).toBe(0);
  });

  it('completes the exact staged Team intent through the route and mints one session', async () => {
    const intentId = crypto.randomUUID(); const email = 'team-route-complete@example.test';
    const begun = await beginTeamApplicationIntent(env.DB, env as any, {
      campusId: 1, intentId, teamId: 2, positionId: null, message: 'Route verified', name: 'Route Volunteer',
      email, phone: null,
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.230' }), 'team-route-e2e'),
    });
    expect(begun.status).toBe('verification_required');
    if (begun.status !== 'verification_required') return;
    const response = await post('/en/serve/apply', new URLSearchParams({
      action: 'verify', intent_id: intentId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString());
    expect(response.status).toBe(303);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('strict-origin');
    expect(response.headers.get('set-cookie') ?? '').toContain(`${SESSION_COOKIE}=`);
    expect(await env.DB.prepare(`SELECT count(*) n FROM team_applications a JOIN people p ON p.id=a.person_id
      WHERE a.team_id=2 AND p.email=?1`).bind(email).first<number>('n')).toBe(1);
    const replay = await post('/en/serve/apply', new URLSearchParams({
      action: 'verify', intent_id: intentId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString());
    expect(replay.status).toBe(200);
    expect(replay.headers.get('set-cookie') ?? '').not.toContain(`${SESSION_COOKIE}=`);
  });

  it('treats an active victim email exactly like an unknown anonymous email', async () => {
    const beforeApps = await env.DB.prepare(`SELECT count(*) n FROM team_applications WHERE person_id=3 AND team_id=2`).first<number>('n');
    const beforeTokens = await env.DB.prepare(`SELECT count(*) n FROM tokens WHERE person_id=3 AND purpose='login'`).first<number>('n');
    const beforeMessages = (await env.DB.prepare(`SELECT count(*) n FROM email_log`).first<number>('n')) ?? 0;
    const victim = await post('/en/serve/apply', new URLSearchParams({ action: 'begin', intent_id: crypto.randomUUID(),
      team_id: '2', name: 'Attacker', email: 'sarah.johnson@example.com', message: 'forged' }).toString());
    const unknown = await post('/en/serve/apply', new URLSearchParams({ action: 'begin', intent_id: crypto.randomUUID(),
      team_id: '2', name: 'Attacker', email: 'unknown-victim@example.test', message: 'forged' }).toString());
    expect(victim.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await env.DB.prepare(`SELECT count(*) n FROM team_applications WHERE person_id=3 AND team_id=2`).first<number>('n')).toBe(beforeApps);
    expect(await env.DB.prepare(`SELECT count(*) n FROM tokens WHERE person_id=3 AND purpose='login'`).first<number>('n')).toBe(beforeTokens);
    expect(await env.DB.prepare(`SELECT count(*) n FROM email_log`).first<number>('n')).toBe(beforeMessages + 2);
  });

  it('honeypot POST lands on the exact same success state and writes nothing', async () => {
    const res = await post('/en/serve/apply', 'team_id=2&name=Bot&email=bot@example.com&website=spam');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('six-digit code');
    const person = await env.DB
      .prepare(`SELECT id FROM people WHERE email = 'bot@example.com'`)
      .first<{ id: number }>();
    expect(person).toBeNull();
  });

  it('signed-in POST applies as the session user; a signed-in duplicate shows the friendly note', async () => {
    const cookie = await sessionCookie(5, 'mark.liu@example.com');
    // Team 3 (Hospitality) — mark has no application there in the seed.
    const res = await post('/en/serve/apply', new URLSearchParams({ action: 'begin', intent_id: crypto.randomUUID(),
      team_id: '3', name: 'Impostor', email: 'other@example.com' }).toString(), { cookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin');
    expect(res.headers.get('location')).toBe('/en/serve/apply?sent=1');
    const app = await env.DB
      .prepare(`SELECT person_id, status FROM team_applications WHERE team_id = 3 AND person_id = 5`)
      .first<{ person_id: number; status: string }>();
    expect(app).toMatchObject({ person_id: 5, status: 'P' });
    // No person was created for the posted email.
    expect(await env.DB.prepare(`SELECT id FROM people WHERE email = 'other@example.com'`).first()).toBeNull();

    // Signed-in duplicate → the dup flag and the "already applied" note (the
    // user owns the account, nothing leaks).
    const dup = await post('/en/serve/apply', new URLSearchParams({ action: 'begin', intent_id: crypto.randomUUID(), team_id: '3' }).toString(), { cookie });
    expect(dup.status).toBe(303);
    expect(dup.headers.get('location')).toBe('/en/serve/apply?sent=1');

    // The dup flag is session-gated: hand-typing it anonymously renders the
    // neutral success, not the note.
    const anonBody = await (await get('/en/serve/apply?sent=1&dup=1')).text();
    expect(anonBody).not.toContain('You already have an application with this team');
  });
});

describe('/en/profile self-update privilege strip', () => {
  it('saves the personal fields but keeps email/role/active unchanged', async () => {
    const cookie = await sessionCookie(5, 'mark.liu@example.com');
    const res = await post(
      '/en/profile',
      'display_name=Mark+Updated&first_name=Mark&last_name=Liu&phone=555-9999&lang=en' +
        '&role=admin&email=stolen@example.com', // privileged fields — must be stripped
      { cookie },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/profile?saved=1');

    const row = await env.DB
      .prepare(`SELECT display_name, phone, lang, role, active, email FROM people WHERE id = 5`)
      .first<{ display_name: string; phone: string; lang: string; role: string; active: number; email: string }>();
    expect(row).toMatchObject({
      display_name: 'Mark Updated',
      phone: '555-9999',
      lang: 'en',
      role: 'member', // NOT admin
      active: 1, // 'active' checkbox absent from the POST yet still active
      email: 'mark.liu@example.com',
    });
  });

  it('replaces interests from the checklist form', async () => {
    const cookie = await sessionCookie(5, 'mark.liu@example.com');
    const res = await post('/en/profile', '_action=saveInterests&interest=worship&interest=care&interest=bogus', {
      cookie,
    });
    expect(res.status).toBe(303);
    const { results } = await env.DB
      .prepare(`SELECT category FROM person_interests WHERE person_id = 5 ORDER BY category`)
      .all<{ category: string }>();
    expect(results.map((r) => r.category)).toEqual(['care', 'worship']); // 'bogus' filtered

    await post('/en/profile', '_action=saveInterests&interest=youth', { cookie });
    const after = await env.DB
      .prepare(`SELECT category FROM person_interests WHERE person_id = 5 ORDER BY category`)
      .all<{ category: string }>();
    expect(after.results.map((r) => r.category)).toEqual(['youth']);
  });

  it('persists self-service birthday/address but never membership_status/joined_on', async () => {
    const cookie = await sessionCookie(5, 'mark.liu@example.com');
    // The POST smuggles admin-only membership fields alongside the legit ones.
    const res = await post(
      '/en/profile',
      'display_name=Mark+Liu&first_name=Mark&last_name=Liu&phone=555-0000&lang=en' +
        '&birthday=1990-05-15&address=42+Grace+St' +
        '&membership_status=member&joined_on=2020-01-01',
      { cookie },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/profile?saved=1');

    const row = await env.DB
      .prepare(`SELECT birthday, address, membership_status, joined_on FROM people WHERE id = 5`)
      .first<{ birthday: string; address: string; membership_status: string; joined_on: string | null }>();
    expect(row).toMatchObject({
      birthday: '1990-05-15', // self-service field DID persist
      address: '42 Grace St',
      membership_status: 'visitor', // admin-only — the smuggled 'member' was ignored
      joined_on: null, // admin-only — never set here
    });
  });
});

describe('/en/profile household card (self-service)', () => {
  it('round-trips create → add dependent → edit → leave for the signed-in member', async () => {
    const cookie = await sessionCookie(6, 'faithful.wang@example.com'); // no household in the seed

    // Create — the creator becomes the adult + primary member.
    const created = await post(
      '/en/profile',
      '_action=createHousehold&name=Wang+Family&address=1+Hope+Ln&phone=555-7000',
      { cookie },
    );
    expect(created.status).toBe(303);
    expect(created.headers.get('location')).toBe('/en/profile?household=1');
    const hh = await env.DB
      .prepare(`SELECT id, name FROM households WHERE deleted_at IS NULL AND name = 'Wang Family'`)
      .first<{ id: number; name: string }>();
    expect(hh).not.toBeNull();
    const primary = await env.DB
      .prepare(`SELECT person_id, role, is_primary FROM household_members WHERE household_id = ? AND person_id = 6`)
      .bind(hh!.id)
      .first<{ person_id: number; role: string; is_primary: number }>();
    expect(primary).toMatchObject({ person_id: 6, role: 'adult', is_primary: 1 });

    // Add a name-only child dependent.
    const added = await post('/en/profile', '_action=addDependent&display_name=Baby+Wang&role=child', { cookie });
    expect(added.status).toBe(303);
    const dep = await env.DB
      .prepare(`SELECT display_name, role, person_id FROM household_members WHERE household_id = ? AND person_id IS NULL`)
      .bind(hh!.id)
      .first<{ display_name: string; role: string; person_id: number | null }>();
    expect(dep).toMatchObject({ display_name: 'Baby Wang', role: 'child', person_id: null });

    // Edit the household name.
    const edited = await post('/en/profile', '_action=updateHousehold&name=Wang+Household&address=&phone=', { cookie });
    expect(edited.status).toBe(303);
    const renamed = await env.DB.prepare(`SELECT name FROM households WHERE id = ?`).bind(hh!.id).first<{ name: string }>();
    expect(renamed?.name).toBe('Wang Household');

    // Leave — last real member, so the household soft-deletes and its dependent
    // is hard-deleted (a dependent cannot outlive its household).
    const left = await post('/en/profile', '_action=leaveHousehold', { cookie });
    expect(left.status).toBe(303);
    const gone = await env.DB
      .prepare(`SELECT COUNT(*) AS n FROM household_members WHERE household_id = ?`)
      .bind(hh!.id)
      .first<{ n: number }>();
    expect(gone?.n).toBe(0);
    const soft = await env.DB
      .prepare(`SELECT deleted_at FROM households WHERE id = ?`)
      .bind(hh!.id)
      .first<{ deleted_at: string | null }>();
    expect(soft?.deleted_at).not.toBeNull();
  });

  it('rejects a second household for someone already in one', async () => {
    // Person 8 (Ben Wu) is not seeded into any household, so the first create
    // succeeds and only the second is rejected.
    const cookie = await sessionCookie(8, 'ben.wu@example.com');
    expect((await post('/en/profile', '_action=createHousehold&name=First+Home', { cookie })).status).toBe(303);
    // A second create surfaces the localized "already in a household" error (no redirect).
    const dupe = await post('/en/profile', '_action=createHousehold&name=Second+Home', { cookie });
    expect(dupe.status).toBe(200);
    expect(await dupe.text()).toContain('You already belong to a household.');
    const count = await env.DB
      .prepare(
        `SELECT COUNT(*) AS n FROM households h
         JOIN household_members hm ON hm.household_id = h.id AND hm.person_id = 8
         WHERE h.deleted_at IS NULL`,
      )
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('renders the seeded Chen household card with live member names for David', async () => {
    // Person 2 (David Chen) is the primary adult of the seeded Chen household.
    const cookie = await sessionCookie(2, 'pastor.david@example.com');
    const page = await get('/en/profile', { cookie });
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('Chen Family'); // the household name
    expect(body).toContain('Amy Chen'); // fellow real adult, live people.display_name
    expect(body).toContain('Ethan Chen'); // name-only child dependent
    expect(body).toContain('88 Cornerstone Way'); // seeded household address
    // David is an adult member, so the manage-dependents form renders for him.
    expect(body).toContain('value="addDependent"');
  });
});

describe('/en/serve/opportunities (public board)', () => {
  it('renders seeded teams + open slots and links to the apply flow with the team preselected', async () => {
    const page = await get('/en/serve/opportunities');
    expect(page.status).toBe(200);
    const body = await page.text();
    // Section (a) — teams accepting applications is non-empty (all three seeded
    // teams appear).
    expect(body).toContain('Worship Team');
    expect(body).toContain('AV Team');
    expect(body).toContain('Hospitality Team');
    // Section (b) — future open self-signup slots is non-empty. The slot dates
    // (the first upcoming Sunday = sunday(0)) render ONLY in this section, so
    // their presence proves the open-signup aggregation returned rows rather than
    // an empty state.
    expect(body).toContain('Vocalist');
    // Dates render with a weekday (e.g. "Sun, Nov 15") so people can place them at a glance.
    const d = Number(sunday(0).split('-')[2]);
    expect(body).toMatch(new RegExp(`Sun, [A-Z][a-z]{2} ${d}\\b`));
    expect(body).toContain('/en/serve/apply?team=1'); // Apply CTA carries the team

    // Following the CTA lands on the apply form with team 1 preselected.
    const apply = await get('/en/serve/apply?team=1');
    expect(apply.status).toBe(200);
    expect(await apply.text()).toContain('name="team_id" value="1"');
  });
});

describe('/en/ministries (public ministry index)', () => {
  it('admin uploads a ministry cover image and the public ministry index renders it', async () => {
    const cookie = await sessionCookie(1, 'admin@example.com');
    const form = new FormData();
    form.set('_action', 'updateCover');
    form.set('ministry_id', '1');
    form.set('cover_image', new File([pngBytes], 'worship-cover.png', { type: 'image/png' }));

    const res = await send(`${ORIGIN}/admin/ministries?tab=ministries`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
      body: form,
      redirect: 'manual',
    });
    expect(res.status).toBe(303);

    const key = await uploadKey(pngBytes.buffer as ArrayBuffer, 'worship-cover.png');
    const row = await env.DB.prepare('SELECT cover_key FROM ministries WHERE id = 1').first<{ cover_key: string }>();
    expect(row?.cover_key).toBe(key);

    const html = await (await get('/en/ministries')).text();
    expect(html).toContain(`/media/${key}`);
  });

  it('remove_cover clears an existing cover and ignores an included file', async () => {
    const cookie = await sessionCookie(1, 'admin@example.com');
    await env.DB.prepare(`UPDATE ministries SET cover_key = 'uploads/existing-cover.png' WHERE id = 2`).run();
    const attemptedKey = await uploadKey(pngBytes.buffer as ArrayBuffer, 'ignored-cover.png');

    const form = new FormData();
    form.set('_action', 'updateCover');
    form.set('ministry_id', '2');
    form.set('remove_cover', '1');
    form.set('cover_image', new File([pngBytes], 'ignored-cover.png', { type: 'image/png' }));

    const res = await send(`${ORIGIN}/admin/ministries?tab=ministries`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
      body: form,
      redirect: 'manual',
    });
    expect(res.status).toBe(303);

    const row = await env.DB.prepare('SELECT cover_key FROM ministries WHERE id = 2').first<{ cover_key: string | null }>();
    expect(row?.cover_key).toBeNull();
    const mediaRow = await env.DB.prepare('SELECT r2_key FROM media WHERE r2_key = ?').bind(attemptedKey).first();
    expect(mediaRow).toBeNull();
  });

  it('invalid MIME upload preserves the existing cover and re-renders with the image error', async () => {
    const cookie = await sessionCookie(1, 'admin@example.com');
    await env.DB.prepare(`UPDATE ministries SET cover_key = 'uploads/current-cover.webp' WHERE id = 3`).run();

    const form = new FormData();
    form.set('_action', 'updateCover');
    form.set('ministry_id', '3');
    form.set('cover_image', new File(['not an image'], 'cover.txt', { type: 'text/plain' }));

    const res = await send(`${ORIGIN}/admin/ministries?tab=ministries`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
      body: form,
      redirect: 'manual',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Unsupported image format');

    const row = await env.DB.prepare('SELECT cover_key FROM ministries WHERE id = 3').first<{ cover_key: string | null }>();
    expect(row?.cover_key).toBe('uploads/current-cover.webp');
  });

  it('leader-scoped cover updates allow managed ministries and ignore unmanaged ones', async () => {
    // Seed anchors: Ben (person 8) leads AV Team (team 2), which belongs to
    // ministry 10. Hospitality (ministry 9) is led by Faithful (person 6).
    const cookie = await sessionCookie(8, 'ben.wu@example.com');
    await env.DB.batch([
      env.DB.prepare(`UPDATE ministries SET cover_key = NULL WHERE id = 10`),
      env.DB.prepare(`UPDATE ministries SET cover_key = 'uploads/hospitality-current.webp' WHERE id = 9`),
    ]);
    const managedKey = await uploadKey(pngBytes.buffer as ArrayBuffer, 'ben-av.png');

    const managed = new FormData();
    managed.set('_action', 'updateCover');
    managed.set('ministry_id', '10');
    managed.set('cover_image', new File([pngBytes], 'ben-av.png', { type: 'image/png' }));
    const managedRes = await send(`${ORIGIN}/admin/ministries?tab=ministries`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
      body: managed,
      redirect: 'manual',
    });
    expect(managedRes.status).toBe(303);
    const av = await env.DB.prepare('SELECT cover_key FROM ministries WHERE id = 10').first<{ cover_key: string | null }>();
    expect(av?.cover_key).toBe(managedKey);

    const unmanaged = new FormData();
    unmanaged.set('_action', 'updateCover');
    unmanaged.set('ministry_id', '9');
    unmanaged.set('cover_image', new File([pngBytes], 'ben-hospitality.png', { type: 'image/png' }));
    const unmanagedRes = await send(`${ORIGIN}/admin/ministries?tab=ministries`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
      body: unmanaged,
      redirect: 'manual',
    });
    expect(unmanagedRes.status).toBe(303);
    const hospitality = await env.DB.prepare('SELECT cover_key FROM ministries WHERE id = 9').first<{ cover_key: string | null }>();
    expect(hospitality?.cover_key).toBe('uploads/hospitality-current.webp');
  });
});
