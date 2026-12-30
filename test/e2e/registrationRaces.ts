import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { MODULE_KEYS } from '../../src/lib/modules';
import { get, ORIGIN, post } from './helpers';

const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
const emails = ['admin@example.com', 'pastor.david@example.com', 'sarah.johnson@example.com', 'grace.lin@example.com', 'mark.liu@example.com'];
const [admin, a, b, c, d] = emails;
const cookies = new Map<string, string>();

// Release the forms together. SELF can pull every body before dispatching
// handlers serially on D1. Those cases check HTTP, pages and mail receipts;
// registrationRaces.d1.test.ts exercises overlapping database operations.
function overlap(count: number) {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return (path: string, form: string, cookie: string) => SELF.fetch(ORIGIN + path, {
    method: 'POST', redirect: 'manual',
    headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (--count === 0) release();
        await ready;
        controller.enqueue(new TextEncoder().encode(form));
        controller.close();
      },
    }, { highWaterMark: 0 }),
  });
}

// A failed fetch must not leave its siblings writing during the next fixture.
async function responsesOf(requests: Promise<Response>[]) {
  const settled = await Promise.allSettled(requests);
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

function submit(email: string, fields: Record<string, string> = {}, send = overlap(1)) {
  const body = new URLSearchParams({
    locale: 'en', event_id: '920', checkoutRequestId: crypto.randomUUID(),
    submission_key: crypto.randomUUID(), '921': 'Main dish', ...fields,
  }).toString();
  return () => send('/api/register/submit', body, cookies.get(email)!);
}

function accepted(res: Response) {
  expect(res.status).toBe(303);
  expect(res.headers.get('location')).toMatch(/^\/en\/register\/manage\?new=1&campus=[\w-]+#t=[\w-]{43}$/);
}

async function badge(res: Response, href: string) {
  expect(res.status).toBe(200);
  const items = (await res.text()).split('</li>').filter(item => item.includes('href="' + href + '"'));
  expect(items).toHaveLength(1);
  return items[0].split('href="' + href + '"')[1].match(/<span\b[^>]*>([^<]*)<\/span>/)?.[1].trim();
}

async function mine(row: { id: number; email: string }) {
  return badge(await get('/en/my/events', { cookie: cookies.get(row.email)! }), '/en/my/events/' + row.id);
}

export function registrationRaces() {
  describe('Free registration through the worker', () => {
    // Vitest timeouts do not cancel async functions. Drain the entire case
    // (including later requests) before closing its client or resetting rows.
    let drained = Promise.resolve();
    function track(running: Promise<void>) {
      drained = running.then(() => {}, () => {});
      return running;
    }
    function scenario(name: string, exercise: () => Promise<void>, timeout?: number) {
      it(name, () => track(exercise()), timeout);
    }
    let db: ReturnType<typeof openDb>['db'];
    const run = (sql: string) => db.prepare(sql).run();
    const roster = async () => (await db.prepare(
      'SELECT id, email, status, party_size FROM registrations WHERE event_id = 920 ORDER BY email',
    ).all<{ id: number; email: string; status: string; party_size: number }>()).results;

    async function notifications(...expected: string[]) {
      const { results } = await db.prepare('SELECT kind, to_email FROM email_log').all<{ kind: string; to_email: string }>();
      expect(results.map(m => m.kind + ':' + m.to_email).sort()).toEqual(expected.sort());
    }

    beforeEach(async ({ onTestFinished }) => {
      await drained;
      const connection = openDb(env as unknown as DbEnv);
      db = connection.db;
      onTestFinished(async () => {
        await drained;
        await connection.end();
      });
      await track(reset());
    });

    async function reset() {
      for (const [index, email] of emails.entries()) {
        cookies.set(email, SESSION_COOKIE + '=' + await mintSession(secret, { id: index + 1, email, sessionEpoch: 0 }));
      }
      const modules = new URLSearchParams({ action: 'modules' });
      for (const key of MODULE_KEYS) modules.append('module.' + key, '1');
      expect((await post('/admin/settings', modules.toString(), { cookie: cookies.get(admin)! })).status).toBe(303);
      for (const table of ['reg_outbox', 'reg_activity', 'reg_answers', 'reg_attendees', 'registrations', 'reg_ticket_types', 'email_log', 'newcomer_rate_limits']) {
        await run('DELETE FROM ' + table);
      }
      await run('UPDATE reg_events SET capacity = 1, waitlist_enabled = 1 WHERE id = 920');
    }

    for (const limit of ['event', 'ticket']) {
      for (const waitlist of [true, false]) {
        scenario('allocates the last ' + limit + ' place once with waitlist ' + (waitlist ? 'on' : 'off'), async () => {
          const fields: Record<string, string> = {};
          if (limit === 'ticket') {
            await run('UPDATE reg_events SET capacity = 5 WHERE id = 920');
            await run('INSERT INTO reg_ticket_types (id, event_id, price_cents, capacity) VALUES (901, 920, 0, 1)');
            await run("INSERT INTO reg_ticket_type_i18n (ticket_type_id, locale, label) VALUES (901, 'en', 'Adult')");
            fields.ticket_0 = '901';
          }
          if (!waitlist) await run('UPDATE reg_events SET waitlist_enabled = 0 WHERE id = 920');
          const contenders = [a, b, c, d];
          const send = overlap(contenders.length);
          const responses = await responsesOf(contenders.map(email => submit(email, fields, send)()));
          const rows = await roster();
          expect(rows.map(r => r.status).sort()).toEqual(waitlist ? ['confirmed', 'waitlist', 'waitlist', 'waitlist'] : ['confirmed']);
          for (const [i, res] of responses.entries()) {
            const row = rows.find(r => r.email === contenders[i]);
            if (row) accepted(res);
            else {
              expect(waitlist).toBe(false);
              expect(res.status).toBe(303);
              expect(res.headers.get('location')).toBe('/en/register/920?error=full');
            }
          }
          const attendees = await db.prepare('SELECT ticket_type_id FROM reg_attendees').all();
          expect(attendees.results).toEqual(rows.map(() => ({ ticket_type_id: limit === 'ticket' ? 901 : null })));
          await notifications(...rows.map(r => 'regConfirm:' + r.email));
          expect(await badge(await get('/en/register'), '/en/register/920')).toBe(waitlist ? 'Join the waitlist' : 'Full');
          if (waitlist) expect(await mine(rows.find(r => r.status === 'waitlist')!)).toBe('On the waitlist');
        });
      }
    }

    scenario('returns the existing registration on a repeated submission and mails once', async () => {
      const retry = submit(a, {}, overlap(2));
      const responses = await responsesOf([retry(), retry()]);
      expect(responses.map(r => r.status)).toEqual([303, 303]);
      const rows = await roster();
      expect(rows).toMatchObject([{ email: a, status: 'confirmed', party_size: 1 }]);
      accepted(responses.find(r => r.headers.get('location')?.includes('#t='))!);
      expect(responses.map(r => r.headers.get('location'))).toContain('/en/my/events/' + rows[0].id + '?new=1');
      await notifications('regConfirm:' + a);
      expect(await mine(rows[0])).toBe('Confirmed');
    });

    // At three seats both cancellations are needed. At four the remaining seat
    // must not admit the next party of three, even if it has only one contact.
    for (const capacity of [3, 4]) scenario('promotes a whole waiting party in order after cancellations (capacity ' + capacity + ')', async () => {
      await run('UPDATE reg_events SET capacity = ' + capacity + ' WHERE id = 920');
      accepted(await submit(a)());
      accepted(await submit(b)());
      accepted(await submit(c, { person_name_1: 'Guest One', person_name_2: 'Guest Two' })());
      accepted(await submit(d, { person_name_1: 'Guest Three', person_name_2: 'Guest Four' })());
      const before = await roster();
      expect(before.find(r => r.email === c)).toMatchObject({ status: 'waitlist', party_size: 3 });
      expect(before.find(r => r.email === d)).toMatchObject({ status: 'waitlist', party_size: 3 });
      expect(await mine(before.find(r => r.email === c)!)).toBe('On the waitlist');
      await notifications(...emails.slice(1).map(email => 'regConfirm:' + email));
      await run('DELETE FROM email_log');
      const send = overlap(2);
      const cancel = (email: string) => send('/admin/registration/920',
        'action=cancel&registration_id=' + before.find(r => r.email === email)!.id, cookies.get(admin)!);
      const results = await responsesOf([cancel(a), cancel(b)]);
      expect(results.map(r => r.status)).toEqual([303, 303]);
      const after = await roster();
      expect(after.filter(r => r.status === 'cancelled').map(r => r.email).sort()).toEqual([a, b].sort());
      expect(after).toHaveLength(4);
      expect(after.find(r => r.email === c)).toMatchObject({ status: 'confirmed', party_size: 3 });
      expect(after.find(r => r.email === d)).toMatchObject({ status: 'waitlist', party_size: 3 });
      const guests = await db.prepare('SELECT name FROM reg_attendees WHERE registration_id = ?1 ORDER BY sort')
        .bind(before.find(r => r.email === c)!.id).all<{ name: string }>();
      expect(guests.results.map(r => r.name)).toEqual([expect.any(String), 'Guest One', 'Guest Two']);
      await notifications('regCancelled:' + a, 'regCancelled:' + b, 'regPromoted:' + c);
      expect(await mine(after.find(r => r.email === c)!)).toBe('Confirmed');
      expect(await mine(after.find(r => r.email === d)!)).toBe('On the waitlist');
    }, 10_000); // Four signups plus two cancellations exceeded 5s on Windows Docker.
  });
}
