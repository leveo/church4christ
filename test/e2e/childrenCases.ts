import { todayInTz } from '../../src/lib/dates';
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const path = '/kiosk/devkiosk1234567890abcdef12345678/household/';
/** The row version the picker shows next to each child. */
export async function createdFields(db: AppDb, ids: number[]): Promise<string> {
  const rows = await Promise.all(ids.map(id => db.prepare('SELECT created_at FROM household_members WHERE id = ?')
    .bind(id).first<{ created_at: string }>()));
  return ids.map((id, i) => `&child-${id}=${encodeURIComponent(rows[i]!.created_at)}`).join('');
}

type Entry = { id: number; security_code: string; checked_out_at: string | null };

type Overlap = <T>(start: () => Promise<T>) => Promise<T>;

// Register before any request warms the worker's dictionaries.
export function kioskLanguages() {
  it('uses the requested dictionary when language settings are unavailable', async () => {
    const opened = openDb(env as unknown as DbEnv);
    try {
      await opened.db.prepare('ALTER TABLE settings RENAME TO paused_settings').run();
      try {
        const response = await get(path + '2?lang=de');
        expect(response.status).toBe(500);
        expect(await response.text()).toContain('Bitte wende dich an das Team.');
      } finally {
        await opened.db.prepare('ALTER TABLE paused_settings RENAME TO settings').run();
      }
    } finally {
      await opened.end();
    }
  });

  for (const [url, label, status] of [
    [path.split('/household/')[0] + '?lang=de', 'Wähle zuerst einen Standort', 409],
    [path + '2?lang=pt-BR', 'Selecione uma unidade', 409],
    [path.split('/household/')[0] + '?lang=es', '<title>Registro de entrada</title>', 200],
    [path + '2?lang=fr', '<title>Enregistrement</title>', 200],
  ] as const) {
    it('localizes the kiosk response for ' + url.split('?')[1], async () => {
      const opened = openDb(env as unknown as DbEnv);
      const { db } = opened;
      const previous = await db.prepare("SELECT value FROM settings WHERE key = 'locale.enabled'").first<string>('value');
      try {
        await db.prepare("INSERT INTO settings (key, value) VALUES ('locale.enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(JSON.stringify(['en', 'zh', 'de', 'pt-BR', 'es', 'fr'])).run();
        const headers: Record<string, string> = {};
        if (status === 409) {
          await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (84, 'kiosk-west', 'West')").run();
          const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
            { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
          headers.cookie = SESSION_COOKIE + '=' + jwt + '; c4c_campus=all';
        }
        const response = await get(url, headers);
        expect(response.status).toBe(status);
        expect(await response.text()).toContain(label);
      } finally {
        if (status === 409) await db.prepare('DELETE FROM campuses WHERE id = 84').run();
        if (previous === null) await db.prepare("DELETE FROM settings WHERE key = 'locale.enabled'").run();
        else await db.prepare("UPDATE settings SET value = ? WHERE key = 'locale.enabled'").bind(previous).run();
        await opened.end();
      }
    });
  }
}

export function childrenCases(overlap: Overlap = start => start()) {
  it('offers localized staff guidance when campus selection cannot finish', async () => {
    const opened = openDb(env as unknown as DbEnv);
    try {
      await opened.db.prepare('ALTER TABLE campuses RENAME TO paused_campuses').run();
      try {
        const response = await get(path + '2?lang=zh');
        expect(response.status).toBe(500);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(response.headers.get('content-type')).toContain('text/html');
        const html = await response.text();
        expect(html).toContain('请向同工求助。');
        expect(html).toContain(`href="${path.split('/household/')[0]}?lang=zh"`);
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('x-frame-options')).toBe('DENY');
        expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      } finally {
        await opened.db.prepare('ALTER TABLE paused_campuses RENAME TO campuses').run();
      }
    } finally {
      await opened.end();
    }
  });

  it('returns the standard response for an unavailable household', async () => {
    expect((await get(path + '99999999999')).status).toBe(404);
  });

  it.each(['99999999999', '0', '-1', 'none', ''])('offers staff guidance for an unavailable visit (%s)', async id => {
    const response = await post(path + '2', 'action=checkout&checkinId=' + id);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Please ask a staff member for help');
  });

  it('opens the admin kiosk link for the only active campus', async () => {
    const opened = openDb(env as unknown as DbEnv);
    const { db } = opened;
    try {
      await db.prepare("INSERT INTO campuses (id, slug, name, active) VALUES (81, 'closed', 'Closed', 0), (82, 'removed', 'Removed', 1)").run();
      await db.prepare('DELETE FROM campuses WHERE id = 82').run();
      const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
        { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
      const cookie = `${SESSION_COOKIE}=${jwt}`;
      const tab = await get('/admin/children?tab=kiosk', { cookie });
      expect(tab.status).toBe(200);
      const url = new URL((await tab.text()).match(/id="kiosk-url"[^>]+value="([^"]+)"/)![1]);
      expect(url.pathname).toBe(path.split('/household/')[0]);
      for (const headers of [{ cookie }, { cookie: cookie + '; c4c_campus=all' }, { cookie: '' }]) {
        expect((await get(url.pathname, headers)).status).toBe(200);
        const home = await get(url.pathname + url.search, headers);
        expect(home.status).toBe(200);
        expect(home.headers.get('cache-control')).toContain('no-store');
        expect((await get(path + '2', headers)).status).toBe(200);
      }
      const event = await db.prepare("INSERT INTO checkin_events (name, active) VALUES ('Play', 1) RETURNING id").first<{ id: number }>();
      const child = await db.prepare("INSERT INTO household_members (household_id, display_name, role) VALUES (2, 'May', 'child') RETURNING id")
        .first<{ id: number }>();
      const body = `action=checkin&serviceDay=${todayInTz()}&member=${child!.id}&event=${event!.id}` + await createdFields(db, [child!.id]);
      const checkin = await post(path + '2', body, { cookie: cookie + '; c4c_campus=all' });
      expect(checkin.status).toBe(200);
      const row = await db.prepare('SELECT id, campus_id, security_code FROM checkins WHERE event_id = ?')
        .bind(event!.id).first<Entry & { campus_id: number }>();
      expect(row?.campus_id).toBe(1);
      expect(await checkin.text()).toContain('>' + row!.security_code + '<');
      const checkout = await post(path + '2', `action=checkout&checkinId=${row!.id}&code=${row!.security_code}`, { cookie });
      expect(checkout.status).toBe(200);
      expect(await db.prepare('SELECT checked_out_at FROM checkins WHERE id = ?').bind(row!.id)
        .first('checked_out_at')).toBeTruthy();
    } finally {
      await db.prepare('DELETE FROM campuses WHERE id IN (81, 82)').run();
      await opened.end();
    }
  });

  it('keeps admin event creation on the selected campus', async () => {
    const opened = openDb(env as unknown as DbEnv);
    const { db } = opened;
    try {
      const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
        { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
      const headers = { cookie: SESSION_COOKIE + '=' + jwt + '; c4c_campus=all' };
      await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (86, 'kiosk-hill', 'Hill')").run();
      const events = '/admin/children/?tab=events';
      const body = 'action=save-event&name=HillPlay';
      const rows = async () => (await db.prepare("SELECT campus_id FROM checkin_events WHERE name = 'HillPlay'").all()).results;
      const all = await get(events, headers);
      expect(all.status).toBe(200);
      expect(await all.text()).not.toContain('>Add event</button>');
      const refused = await post(events, body, headers);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain('Switch campus');
      expect(await rows()).toEqual([]);
      await db.prepare('UPDATE campuses SET active = 0 WHERE id = 1').run();
      expect(await (await get(events, headers)).text()).toContain('>Add event</button>');
      expect((await post(events, body, headers)).status).toBe(303);
      expect(await rows()).toEqual([{ campus_id: 86 }]);
      const tab = await get('/admin/children/?tab=kiosk', headers);
      const url = new URL((await tab.text()).match(/id="kiosk-url"[^>]+value="([^"]+)"/)![1]);
      expect(url.searchParams.get('campus')).toBe('kiosk-hill');
      await db.prepare("INSERT INTO households (id, name, campus_id) VALUES (806, 'Hill', 86)").run();
      await db.prepare("INSERT INTO household_members (id, household_id, display_name, role, campus_id) VALUES (806, 806, 'Birch', 'child', 86)").run();
      const home = await get(url.pathname + url.search + '&q=Birch');
      const html = await home.text();
      expect(html).toContain('name="campus" value="kiosk-hill"');
      expect(html).toContain('household/806?lang=en&amp;campus=kiosk-hill');
      const picker = await get(url.pathname + '/household/806' + url.search);
      const page = await picker.text();
      const event = await db.prepare("SELECT id FROM checkin_events WHERE name = 'HillPlay'").first('id');
      expect(page).toContain('name="event" value="' + event + '"');
      expect(page).toContain('?lang=en&amp;campus=kiosk-hill');
    } finally {
      await db.prepare('UPDATE campuses SET active = 1 WHERE id = 1').run();
      await db.prepare("DELETE FROM checkin_events WHERE name = 'HillPlay'").run();
      await db.prepare('DELETE FROM household_members WHERE id = 806').run();
      await db.prepare('DELETE FROM households WHERE id = 806').run();
      await db.prepare('DELETE FROM campuses WHERE id = 86').run();
      await opened.end();
    }
  });

  it('uses the remaining campus and closes an inactive kiosk', async () => {
    const opened = openDb(env as unknown as DbEnv);
    const { db } = opened;
    try {
      await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (83, 'south', 'South')").run();
      await db.prepare('UPDATE campuses SET active = 0 WHERE id = 1').run();
      const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
        { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
      const cookie = `${SESSION_COOKIE}=${jwt}`;
      const tab = await get('/admin/children?tab=kiosk', { cookie });
      const url = new URL((await tab.text()).match(/id="kiosk-url"[^>]+value="([^"]+)"/)![1]);
      const saved = await db.prepare("SELECT value FROM campus_settings WHERE campus_id = 83 AND key = 'children.kiosk_token'").first('value');
      expect(saved).toBeTruthy();
      expect(url.pathname).toBe('/kiosk/' + saved);
      expect((await get(url.pathname, { cookie })).status).toBe(200);
      expect((await get(url.pathname)).status).toBe(200);
      await db.prepare("INSERT INTO households (id, name, campus_id) VALUES (803, 'Birch', 83)").run();
      await db.prepare("INSERT INTO household_members (id, household_id, display_name, role, campus_id) VALUES (803, 803, 'Leaf', 'child', 83)").run();
      await db.prepare("INSERT INTO checkin_events (id, name, campus_id) VALUES (803, 'Play', 83)").run();
      const household = url.pathname + '/household/803';
      expect((await get(household, { cookie })).status).toBe(200);
      const body = `action=checkin&serviceDay=${todayInTz()}&member=803&event=803` + await createdFields(db, [803]);
      const admitted = await post(household, body);
      expect(admitted.status).toBe(200);
      const row = await db.prepare('SELECT id, security_code, campus_id FROM checkins WHERE event_id = 803')
        .first<Entry & { campus_id: number }>();
      expect(row?.campus_id).toBe(83);
      const pickup = `action=checkout&checkinId=${row!.id}&code=${row!.security_code}`;
      await db.prepare('UPDATE campuses SET active = 0 WHERE id = 83').run();
      expect((await post(household, pickup, { cookie })).status).toBe(403);
      expect((await post(household, body, { cookie })).status).toBe(403);
      expect((await post(household, body)).status).toBe(404);
      await db.prepare('UPDATE campuses SET active = 1 WHERE id = 1').run();
      expect((await post(household + url.search, body, { cookie })).status).toBe(403);
      expect((await post(household + url.search, body)).status).toBe(404);
      expect((await post(household + url.search, pickup)).status).toBe(404);
      expect(await db.prepare('SELECT id, checked_out_at FROM checkins WHERE event_id = 803').first())
        .toEqual({ id: row!.id, checked_out_at: null });
    } finally {
      await db.prepare('UPDATE campuses SET active = 1 WHERE id = 1').run();
      await db.prepare('DELETE FROM checkins WHERE campus_id = 83').run();
      await db.prepare('DELETE FROM checkin_events WHERE id = 803').run();
      await db.prepare('DELETE FROM household_members WHERE id = 803').run();
      await db.prepare('DELETE FROM households WHERE id = 803').run();
      await db.prepare('DELETE FROM campuses WHERE id = 83').run();
      await opened.end();
    }
  });

  for (const scenario of ['household', 'service day', 'pickup', 'staff'] as const) {
    it(`keeps the kiosk and roster consistent for ${scenario}`, async () => {
      const opened = openDb(env as unknown as DbEnv);
      const { db } = opened;
      try {
        const event = await db.prepare("INSERT INTO checkin_events (name, active) VALUES ('Kiosk Room', 1) RETURNING id")
          .first<{ id: number }>();
        const roster = async () => (await db.prepare(
          'SELECT id, security_code, checked_out_at FROM checkins WHERE event_id = ? ORDER BY household_member_id',
        ).bind(event!.id).all<Entry>()).results;
        const family = await db.prepare("INSERT INTO households (name) VALUES ('Lin') RETURNING id").first<{ id: number }>();
        const children = await db.prepare(`INSERT INTO household_members (household_id, display_name, role)
          VALUES (?, 'Noah Lin', 'child'), (?, 'Lily Lin', 'child') RETURNING id`)
          .bind(family!.id, family!.id).all<{ id: number }>();
        const members = children.results.map(row => '&member=' + row.id).join('');
        const body = `action=checkin&serviceDay=${todayInTz()}${members}&event=${event!.id}`
          + await createdFields(db, children.results.map(row => row.id));
        const response = await post(path + family!.id, body);
        expect(response.status).toBe(200);
        const html = await response.text();
        const initial = await roster();
        expect(initial).toHaveLength(2);
        const [first, second] = initial;
        const code = first.security_code;
        expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}$/);
        expect(second.security_code).toBe(code);
        expect(initial.map(row => row.checked_out_at)).toEqual([null, null]);
        expect(html).toContain('Noah Lin');
        expect(html).toContain('Lily Lin');
        expect(html.match(/<p class="kiosk-pickup-code[^"]*">([^<]+)<\/p>/)?.[1]).toBe(code);

        const pickup = async (value?: string, household = family!.id) => {
          const result = await post(path + household, `action=checkout&checkinId=${first.id}` + (value === undefined ? '' : '&code=' + value));
          expect(result.status).toBe(200);
          return result.text();
        };
        if (scenario === 'household') {
          expect(await pickup(code, 1)).toContain('Please ask a staff member for help');
          expect(await roster()).toEqual(initial);
        } else if (scenario === 'service day') {
          await db.prepare("UPDATE checkins SET checkin_date = '2001-01-01' WHERE id = ?").bind(first.id).run();
          expect(await pickup(code)).toContain('Please ask a staff member for help');
          expect(await roster()).toEqual(initial);
        } else if (scenario === 'staff') {
          const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
          const jwt = await mintSession(secret, { id: 2, email: 'pastor.david@example.com', sessionEpoch: 0 });
          const result = await post('/admin/children', `action=checkout&checkinId=${first.id}`, { cookie: `${SESSION_COOKIE}=${jwt}` });
          expect(result.status).toBe(403);
          expect(await roster()).toEqual(initial);
          const admin = await mintSession(secret, { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
          const staff = await get('/admin/children?tab=today', { cookie: `${SESSION_COOKIE}=${admin}` });
          expect(staff.status).toBe(200);
          expect(await staff.text()).toContain('>' + code + '<');
          const { checked_in_at: time } = (await db.prepare('SELECT checked_in_at FROM checkins WHERE id = ?')
            .bind(first.id).first<{ checked_in_at: string }>())!;
          const override = await post('/admin/children', `action=checkout&checkinId=${first.id}&visitCode=${code}&visitTime=${encodeURIComponent(time)}`, {
            cookie: `${SESSION_COOKIE}=${admin}`,
          });
          expect(override.status).toBe(303);
          const late = await post(path + family!.id, body);
          expect(await late.text()).toContain('reopen the household page');
          expect(await roster()).toEqual([{ ...first, checked_out_at: expect.any(String) }, second]);
        } else {
          const form = (id: number) => `name="checkinId" value="${id}"`;
          const reload = await get(path + family!.id);
          expect(reload.status).toBe(200);
          const page = await reload.text();
          expect(page).toContain(form(first.id));
          expect(page).toMatch(/<script[^>]*>[^<]*form\[data-kiosk-submit\][^<]*<\/script>/);
          expect(page.match(/<form method="post" data-kiosk-submit/g)).toHaveLength(2);
          expect(page).toContain('Use the first confirmation or ask a staff member');
          expect(page).toContain(`for="code-${first.id}"`);
          expect(page).not.toContain('class="kiosk-pickup-code');
          expect(page).not.toMatch(new RegExp(`\\b${code}\\b`));
          const wrong = await pickup(code === 'AAAA' ? 'BBBB' : 'AAAA');
          expect(wrong).toContain(form(first.id));
          expect(wrong).toContain('That code does not match');
          expect(await roster()).toEqual(initial);
          const done = await pickup(code.toLowerCase());
          expect(done).not.toContain(form(first.id));
          expect(done).toContain(form(second.id));
          const closed = await roster();
          expect(closed).toEqual([{ ...first, checked_out_at: expect.any(String) }, second]);
          // Make even a second update within the same clock tick observable.
          await db.prepare("UPDATE checkins SET checked_out_at = '2001-01-01 12:00:00' WHERE id = ?").bind(first.id).run();
          const beforeReplay = await roster();
          const repeated = await pickup(code.toLowerCase());
          expect(repeated).toContain('This pickup has already been recorded.');
          expect(repeated).not.toContain('That code does not match');
          expect(repeated).not.toContain(form(first.id));
          expect(repeated).not.toContain('2001-01-01 12:00:00');
          expect(repeated).not.toContain(code);
          expect(await roster()).toEqual(beforeReplay);
          for (const value of ['0000', undefined]) {
            expect(await pickup(value)).toBe(repeated);
            expect(await roster()).toEqual(beforeReplay);
          }
        }
      } finally {
        await opened.end();
      }
    });
  }
  for (const scenario of ['one child', 'siblings', 'opposite order', 'family visits', 'write notice', 'campus selection', 'family batch'] as const) {
    it(`shows the submitted roster for ${scenario}`, async () => {
      const opened = openDb(env as unknown as DbEnv);
      const { db } = opened;
      try {
        const family = await db.prepare("INSERT INTO households (name) VALUES ('Oak') RETURNING id").first<{ id: number }>();
        const url = path + family!.id;
        const children = await db.prepare(`INSERT INTO household_members (household_id, display_name, role)
          VALUES (?, 'Ash Oak', 'child'), (?, 'Elm Oak', 'child'), (?, 'Fir Oak', 'child') RETURNING id`)
          .bind(family!.id, family!.id, family!.id).all<{ id: number }>();
        const [a, b, c] = children.results.map(row => row.id);
        const event = await db.prepare("INSERT INTO checkin_events (name, active) VALUES ('Garden', 1) RETURNING id")
          .first<{ id: number }>();
        const roster = async () => (await db.prepare(
          'SELECT * FROM checkins WHERE event_id = ? ORDER BY household_member_id',
        ).bind(event!.id).all<Entry>()).results;
        const picker = async () => {
          const response = await get(url);
          expect(response.status).toBe(200);
          expect(response.headers.get('cache-control')).toContain('no-store');
          const html = await response.text();
          expect(html).toContain('<form method="post" data-kiosk-submit');
          const form = new URLSearchParams({ action: 'checkin', event: String(event!.id) });
          for (const match of html.matchAll(/name="(serviceDay|child-[0-9]+|pickup-[0-9]+-[0-9]+)" value="([^"]+)"/g)) {
            form.set(match[1], match[2]);
          }
          expect(form.get('serviceDay')).toBe(todayInTz());
          return form;
        };
        const firstForm = await picker();
        const submit = async (ids: number[], form = firstForm) => {
          const data = new URLSearchParams(form);
          for (const id of ids) data.append('member', String(id));
          const response = await post(url, data.toString());
          expect(response.status).toBe(200);
          expect(response.headers.get('cache-control')).toContain('no-store');
          const html = await response.text();
          const receipt = html.match(/<p class="kiosk-pickup-code[^"]*">([^<]+)<\/p>/)?.[1];
          return { html, receipt };
        };
        if (scenario === 'write notice') {
          // A temporary one-entry limit exercises an unrelated database failure.
          await db.prepare('CREATE UNIQUE INDEX kiosk_limit ON checkins(event_id) WHERE event_id = ' + event!.id).run();
          try {
            const result = await post(url + '?lang=zh', firstForm + '&member=' + a + '&member=' + b);
            expect(result.status).toBe(500);
            expect(result.headers.get('cache-control')).toContain('no-store');
            const html = await result.text();
            expect(html).toContain('请向同工求助');
            expect(html).not.toContain('Oak');
            expect(html).not.toContain('kiosk_limit');
            expect(await roster()).toEqual([]);
          } finally {
            await db.prepare('DROP INDEX kiosk_limit').run();
          }
          return;
        }
        if (scenario === 'campus selection') {
          const oldForm = new URLSearchParams(firstForm);
          oldForm.set('serviceDay', '2000-01-01');
          const previous = await submit([a], oldForm);
          expect(previous.receipt).toBeUndefined();
          expect(previous.html).toContain('reopen the household page');
          expect(await roster()).toEqual([]);
          const receipt = await submit([a]);
          const before = await roster();
          expect(before).toHaveLength(1);
          const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
            { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
          await db.prepare("INSERT INTO campuses (id, slug, name, active) VALUES (85, 'east', 'East', 1), (81, 'closed', 'Closed', 0)").run();
          const headers = { cookie: `${SESSION_COOKIE}=${jwt}; c4c_campus=all` };
          for (const response of [await get(path.split('/household/')[0], headers),
            await post(url, firstForm + '&member=' + b, headers),
            await post(url, `action=checkout&checkinId=${before[0].id}&code=${receipt.receipt}`, headers)]) {
            expect(response.status).toBe(409);
            expect(await response.text()).toContain('Select a campus');
          }
          const settings = () => db.prepare("SELECT value FROM settings WHERE key = 'children.kiosk_token'").first('value');
          const original = await settings();
          expect((await post('/admin/children?tab=kiosk', 'action=regen-token&campusId=1', headers)).status).toBe(409);
          expect((await post('/admin/children?tab=kiosk', 'action=regen-token', headers)).status).toBe(409);
          expect(await settings()).toBe(original);
          const choose = '/admin/children?tab=kiosk&open=1';
          const prompt = await get(path.split('/household/')[0], headers);
          expect(await prompt.text()).toContain('href="/admin/children?tab=kiosk&amp;open=1#workspace-campus"');
          const options = await get(choose, headers);
          expect(options.status).toBe(200);
          const panel = await options.text();
          expect(panel).toContain('name="next" value="/admin/children?tab=kiosk&amp;open=1"');
          expect(panel).toContain('value="east"');
          expect(panel).not.toContain('value="closed"');
          expect(panel).not.toContain('id="kiosk-url"');
          const switched = await post('/campus/switch', new URLSearchParams({ campus: 'east', next: choose }).toString(), headers);
          expect(switched.status).toBe(303);
          expect(switched.headers.get('location')).toBe(choose);
          const selected = { cookie: `${SESSION_COOKIE}=${jwt}; ${switched.headers.get('set-cookie')!.split(';')[0]}` };
          const resume = await get(choose, selected);
          expect(resume.status).toBe(303);
          const target = new URL(resume.headers.get('location')!, 'https://church.example');
          const saved = await db.prepare("SELECT value FROM campus_settings WHERE campus_id = 85 AND key = 'children.kiosk_token'").first('value');
          expect(target.pathname).toBe('/kiosk/' + saved);
          expect((await get(target.pathname + target.search, selected)).status).toBe(200);
          expect((await get(target.pathname + target.search)).status).toBe(200);
          const adminUrl = '/admin/children?tab=kiosk';
          const tab = await get(adminUrl, selected);
          const regenerate = 'action=regen-token&campusId=85';
          const other = { cookie: SESSION_COOKIE + '=' + jwt + '; c4c_campus=main' };
          expect((await post(adminUrl, 'action=regen-token', selected)).status).toBe(409);
          expect((await post(adminUrl, regenerate, other)).status).toBe(409);
          expect(await settings()).toBe(original);
          expect((await get(target.pathname + target.search)).status).toBe(200);
          expect(await tab.text()).toContain('name="campusId" value="85"');
          expect((await post(adminUrl, regenerate, selected)).status).toBe(303);
          expect((await get(target.pathname + target.search)).status).toBe(404);
          expect(await settings()).toBe(original);
          expect(await roster()).toEqual(before);
          return;
        }
        if (scenario === 'family batch') {
          await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (98, 'oak', 'Oak')").run();
          await db.prepare(`INSERT INTO checkins (campus_id, event_id, household_id, household_member_id, child_name, security_code, checkin_date)
            VALUES (98, ?, ?, ?, 'Elm Oak', 'KL23', ?)`).bind(event!.id, family!.id, b, todayInTz()).run();
          const before = await roster();
          const response = await submit([a, b]);
          expect(response.receipt).toBeUndefined();
          expect(response.html).toContain('Please ask a staff member for help');
          await post(url, `action=checkout&checkinId=${before[0].id}&code=KL23`);
          expect(await roster()).toEqual(before);
          return;
        }
        if (scenario === 'opposite order') {
          const secondForm = await picker();
          const results = await overlap(() => Promise.all([submit([a, b]), submit([b, a], secondForm)]));
          const receipts = results.filter(r => r.receipt);
          expect(receipts).toHaveLength(1);
          expect(receipts[0].html).toContain('Ash Oak, Elm Oak');
          expect(results.find(r => !r.receipt)?.html).toContain('Already checked in');
          expect((await roster()).map(r => r.security_code)).toEqual([receipts[0].receipt, receipts[0].receipt]);
          return;
        }
        const same = scenario === 'one child';
        const otherForm = await picker();
        const start = () => Promise.all([submit([a]), submit([same ? a : b], otherForm)]);
        const responses = scenario === 'family visits' ? await start() : await overlap(start);
        const initial = await roster();
        expect(initial).toHaveLength(same ? 1 : 2);
        expect(responses.map(r => r.receipt).filter(Boolean).sort()).toEqual(initial.map(row => row.security_code).sort());
        if (same) {
          const skipped = responses.find(r => !r.receipt)!;
          expect(skipped.html).toContain('Already checked in');
          expect(skipped.html).not.toContain(initial[0].security_code);
          return;
        }
        const [first, second] = initial;
        expect(second.security_code).toMatch(/^[A-HJKMNP-Z2-9]{4}$/);
        expect(responses[0].receipt).toBe(first.security_code);
        expect(responses[1].receipt).toBe(second.security_code);
        if (scenario === 'siblings') return;

        const again = await submit([a, b]);
        expect(again.receipt).toBeUndefined();
        expect(again.html).toContain('Use the first confirmation');
        expect(await roster()).toEqual(initial);
        const pickup = async (row: Entry, code: string) => {
          const res = await post(url, `action=checkout&checkinId=${row.id}&code=${code}`);
          expect(res.status).toBe(200);
          return res.text();
        };
        const otherCode = second.security_code !== first.security_code ? second.security_code
          : first.security_code === 'AAAA' ? 'BBBB' : 'AAAA';
        await pickup(first, otherCode);
        expect(await roster()).toEqual(initial);
        await pickup(first, first.security_code);
        const released = await roster();
        expect(released[0].checked_out_at).toBeTruthy();
        const late = await submit([a]);
        expect(late.receipt).toBeUndefined();
        expect(late.html).toContain('reopen the household page');
        expect(await roster()).toEqual(released);
        const fresh = await picker();
        const field = `pickup-${a}-${event!.id}`;
        expect(fresh.get(field)).toBe(released[0].checked_out_at);
        for (const variation of ['changed', 'repeated', 'missing day']) {
          const changed = new URLSearchParams(fresh);
          if (variation === 'changed') changed.set(field, fresh.get(field) + '0');
          if (variation === 'repeated') changed.append(field, fresh.get(field)!);
          if (variation === 'missing day') changed.delete('serviceDay');
          expect((await submit([a, a], changed)).receipt).toBeUndefined();
          expect(await roster()).toEqual(released);
        }
        const mixed = await submit([a, b, c], fresh);
        expect(mixed.receipt).toBeTruthy();
        expect(mixed.receipt).not.toBe(first.security_code);
        expect(mixed.html).toContain('Ash Oak, Fir Oak');
        expect(mixed.html).toContain('Elm Oak — Already checked in');
        const current = await roster();
        expect(current).toEqual([
          expect.objectContaining({ checked_out_at: null, security_code: mixed.receipt }),
          second, expect.objectContaining({ checked_out_at: null, security_code: mixed.receipt }),
        ]);
        expect(await pickup(first, first.security_code)).toContain('That code does not match');
        expect(await roster()).toEqual(current);
        await pickup(first, mixed.receipt!);
        const final = await roster();
        expect(final[0].checked_out_at).toBeTruthy();
        expect((await submit([a], fresh)).receipt).toBeUndefined();
        expect(await roster()).toEqual(final);
        const other = await db.prepare("INSERT INTO checkin_events (name, active) VALUES ('Lake', 1) RETURNING id")
          .first<{ id: number }>();
        const moved = new URLSearchParams(fresh);
        moved.set('event', String(other!.id));
        expect((await submit([a, b], moved)).receipt).toBeUndefined();
        const currentPicker = await picker();
        currentPicker.set('event', String(other!.id));
        const next = await submit([a, a, b], currentPicker);
        expect(next.receipt).toBeTruthy();
        expect(next.receipt).not.toBe(mixed.receipt);
        expect(next.html).toContain('Elm Oak — Already checked in');
        const admitted = await db.prepare('SELECT household_member_id, security_code FROM checkins WHERE event_id = ?')
          .bind(other!.id).all();
        expect(admitted.results).toEqual([{ household_member_id: a, security_code: next.receipt }]);
        await pickup(second, second.security_code);
        expect((await roster())[1].checked_out_at).toBeTruthy();
      } finally {
        if (scenario === 'campus selection') {
          await db.prepare('DELETE FROM campuses WHERE id IN (81, 85)').run();
        }
        if (scenario === 'family batch') {
          await db.prepare('DELETE FROM checkins WHERE campus_id = 98').run();
          await db.prepare('DELETE FROM campuses WHERE id = 98').run();
        }
        await opened.end();
      }
    });
  }
}
