import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const path = '/kiosk/devkiosk1234567890abcdef12345678/household/';
type Entry = { id: number; security_code: string; checked_out_at: string | null };

export function childrenCases() {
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
        const response = await post(path + '2', `action=checkin&member=8&member=9&event=${event!.id}`);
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

        const pickup = async (value: string, household = 2) => {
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
          const override = await post('/admin/children', `action=checkout&checkinId=${first.id}`, {
            cookie: `${SESSION_COOKIE}=${admin}`,
          });
          expect(override.status).toBe(303);
          expect(await roster()).toEqual([{ ...first, checked_out_at: expect.any(String) }, second]);
        } else {
          const form = (id: number) => `name="checkinId" value="${id}"`;
          const reload = await get(path + '2');
          expect(reload.status).toBe(200);
          const page = await reload.text();
          expect(page).toContain(form(first.id));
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
}
