import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { createRegistration, saveEvent } from '../src/lib/regDb';
import { adminCancelRegistration } from '../src/lib/regAdmin';
import { notifyAfterRelease } from '../src/lib/regNotify';

// SELF.fetch can serialize D1 handlers even with simultaneous form reads.
// Start the operations directly so their reads can overlap before D1 batches.
const db = env.DB;
const event = (capacity: number, waitlist = true) => saveEvent(db, {
  title_en: 'Race', starts_at: '2036-03-01 10:00:00', active: 1, capacity,
  waitlist_enabled: waitlist ? 1 : 0,
});

function register(eventId: number, name: string, size = 1, ticketTypeId?: number) {
  return createRegistration(db, {
    eventId, name, personId: null, email: name + '@example.com', submissionKey: 'race-' + eventId + '-' + name,
    status: 'confirmed', amountCents: 0, currency: 'usd', answers: [],
    attendees: Array.from({ length: size }, (_, i) => ({ name: name + i, ticketTypeId })),
  });
}

for (const limit of ['event', 'ticket']) {
  it.each([true, false])('allocates one ' + limit + ' place with waitlist %s', async waitlist => {
    const id = await event(limit === 'event' ? 1 : 4, waitlist);
    let ticket: number | undefined;
    if (limit === 'ticket') {
      const row = await db.prepare('INSERT INTO reg_ticket_types (event_id, price_cents, capacity) VALUES (?, 0, 1) RETURNING id')
        .bind(id).first<{ id: number }>();
      ticket = row!.id;
    }
    const outcomes = await Promise.all(['a', 'b', 'c', 'd'].map(name =>
      register(id, name, 1, ticket).then(r => r.status, (error: Error) => error.message)));
    const other = waitlist ? 'waitlist' : 'event_full';
    expect(outcomes.sort()).toEqual(['confirmed', other, other, other]);
    const rows = await db.prepare('SELECT status FROM registrations WHERE event_id = ? ORDER BY status').bind(id).all();
    expect(rows.results).toEqual(outcomes.filter(status => status !== 'event_full').map(status => ({ status })));
  });
}

it('recovers the winning registration when two copies of a form race', async () => {
  const id = await event(2);
  const results = await Promise.allSettled([register(id, 'retry'), register(id, 'retry')]);
  const rows = await db.prepare('SELECT id FROM registrations WHERE event_id = ?').bind(id).all<{ id: number }>();
  expect(rows.results).toHaveLength(1);
  for (const result of results) {
    expect(result).toMatchObject({ status: 'fulfilled', value: { id: rows.results[0].id, status: 'confirmed' } });
  }
  expect(results.filter(r => r.status === 'fulfilled' && r.value.manageToken)).toHaveLength(1);
});

it.each([3, 4])('cancels in parallel and mails only the first whole party at capacity %i', async capacity => {
  const id = await event(capacity);
  const a = await register(id, 'a');
  const b = await register(id, 'b');
  const first = await register(id, 'first', 3);
  const next = await register(id, 'next', 3);
  expect([a.status, b.status, first.status, next.status]).toEqual(['confirmed', 'confirmed', 'waitlist', 'waitlist']);
  await db.prepare('DELETE FROM email_log').run();
  const results = await Promise.allSettled([a, b].map(async r => {
    const release = await adminCancelRegistration(db, r.id, {}, { actor: null });
    if (!release.ok) throw new Error(release.code);
    await notifyAfterRelease(env, db, { cancelledId: r.id, promoted: release.promoted });
    return release.promoted;
  }));
  const promoted = results.flatMap(r => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  });
  const roster = await db.prepare('SELECT id, status, party_size FROM registrations WHERE event_id = ? ORDER BY id').bind(id).all();
  expect(roster.results).toEqual([
    { id: a.id, status: 'cancelled', party_size: 1 },
    { id: b.id, status: 'cancelled', party_size: 1 },
    { id: first.id, status: 'confirmed', party_size: 3 },
    { id: next.id, status: 'waitlist', party_size: 3 },
  ]);
  expect((await db.prepare('SELECT kind, to_email FROM email_log ORDER BY to_email').all()).results).toEqual([
    { kind: 'regCancelled', to_email: 'a@example.com' },
    { kind: 'regCancelled', to_email: 'b@example.com' },
    { kind: 'regPromoted', to_email: 'first@example.com' },
  ]);
  expect(promoted).toEqual([first.id]);
});
