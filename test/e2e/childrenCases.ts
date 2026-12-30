import { todayInTz } from '../../src/lib/dates';
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const path = '/kiosk/devkiosk1234567890abcdef12345678/household/';
type Entry = { id: number; security_code: string; checked_out_at: string | null };

type Overlap = <T>(start: () => Promise<T>) => Promise<T>;

export function childrenCases(overlap: Overlap = start => start()) {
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
        const body = `action=checkin&serviceDay=${todayInTz()}${members}&event=${event!.id}`;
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

        const pickup = async (value: string, household = family!.id) => {
          const result = await post(path + household, `action=checkout&checkinId=${first.id}&code=${value}`);
          expect(result.status).toBe(200);
          return result.text();
        };
        if (scenario === 'household') {
          await pickup(code, 1);
          expect(await roster()).toEqual(initial);
        } else if (scenario === 'service day') {
          await db.prepare("UPDATE checkins SET checkin_date = '2001-01-01' WHERE id = ?").bind(first.id).run();
          await pickup(code);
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
          const override = await post('/admin/children', `action=checkout&checkinId=${first.id}`, {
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
          expect(page).toContain('Use the first confirmation or ask a staff member');
          expect(page).toContain(`for="code-${first.id}"`);
          expect(page).not.toContain('class="kiosk-pickup-code');
          expect(page).not.toMatch(new RegExp(`\\b${code}\\b`));
          const wrong = await pickup(code === 'AAAA' ? 'BBBB' : 'AAAA');
          expect(wrong).toContain(form(first.id));
          expect(await roster()).toEqual(initial);
          const done = await pickup(code.toLowerCase());
          expect(done).not.toContain(form(first.id));
          expect(done).toContain(form(second.id));
          const closed = await roster();
          expect(closed).toEqual([{ ...first, checked_out_at: expect.any(String) }, second]);
          // Make even a second update within the same clock tick observable.
          await db.prepare("UPDATE checkins SET checked_out_at = '2001-01-01 12:00:00' WHERE id = ?").bind(first.id).run();
          const beforeReplay = await roster();
          await pickup(code);
          expect(await roster()).toEqual(beforeReplay);
        }
      } finally {
        await opened.end();
      }
    });
  }
  for (const scenario of ['one child', 'siblings', 'family visits', 'campus selection', 'family batch'] as const) {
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
          const form = new URLSearchParams({ action: 'checkin', event: String(event!.id) });
          for (const match of html.matchAll(/name="(serviceDay|pickup-[0-9]+-[0-9]+)" value="([^"]+)"/g)) {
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
          const headers = { cookie: `${SESSION_COOKIE}=${jwt}; c4c_campus=all` };
          for (const response of [await get(path.split('/household/')[0], headers),
            await post(url, firstForm + '&member=' + b, headers),
            await post(url, `action=checkout&checkinId=${before[0].id}&code=${receipt.receipt}`, headers)]) {
            expect(response.status).toBe(409);
            expect(await response.text()).toContain('Select a campus');
          }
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
          expect(response.html).toContain('reopen the household page');
          await post(url, `action=checkout&checkinId=${before[0].id}&code=KL23`);
          expect(await roster()).toEqual(before);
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
        await pickup(first, first.security_code);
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
        await opened.end();
      }
    });
  }
}
