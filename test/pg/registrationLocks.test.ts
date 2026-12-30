import { afterAll, describe, expect, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { adminMoveStatus } from '../../src/lib/regAdmin';
import { createRegistration, promoteWaitlist, saveEvent } from '../../src/lib/regDb';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('registration decisions behind another event writer', () => {
  const writer = hasPg ? pgClient() : (null as never);
  const reader = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(reader);
  afterAll(async () => { await Promise.all([writer?.end(), reader?.end()]); });

  it.each(['promotion', 'staff move', 'cancelled candidate'])('rechecks a %s after the writer commits', async action => {
    const eventId = await saveEvent(db, {
      title_en: 'One seat', starts_at: '2036-03-01 10:00:00', active: 1, capacity: 1, waitlist_enabled: 1,
    });
    const register = (name: string) => createRegistration(db, {
      eventId, personId: null, name, email: name + '@example.com',
      status: 'confirmed', amountCents: 0, currency: 'usd', answers: [],
    });
    const other = await register('other');
    const waiting = await register('waiting');
    expect(waiting.status).toBe('waitlist');
    await writer`UPDATE registrations SET status = 'waitlist' WHERE id = ${other.id}`;

    // The contender sees a free seat and a waiting candidate until commit.
    // Hold the same event lock as a seat writer. Observe actual blocking instead
    // of guessing how many milliseconds the contender needs to reach its batch.
    const contend = () => action === 'staff move'
      ? adminMoveStatus(db, waiting.id, { version: 1, to: 'confirmed' }, { actor: null })
      : promoteWaitlist(db, eventId, { exclude: [other.id] });
    let result!: ReturnType<typeof contend>;
    let finished = false;
    await writer.begin(async tx => {
      await tx`SELECT id FROM reg_events WHERE id = ${eventId} FOR NO KEY UPDATE`;
      if (action === 'cancelled candidate') {
        await tx`UPDATE registrations SET status = 'cancelled' WHERE id = ${waiting.id}`;
      } else {
        await tx`UPDATE registrations SET status = 'confirmed' WHERE id = ${other.id}`;
      }
      result = contend();
      result.then(() => { finished = true; }, () => { finished = true; });
      const deadline = Date.now() + 10_000;
      while (!finished && Date.now() < deadline) {
        const blocked = await tx`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`;
        if (blocked.length) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (!finished) throw new Error('Contender neither finished nor waited on the event writer');
    });
    const decision = await result;
    if (action === 'staff move') expect(decision).toMatchObject({ ok: false, code: 'NEEDS_CONFIRM' });
    else expect(decision).toEqual([]);
    const rows = await writer`SELECT status FROM registrations WHERE event_id = ${eventId} ORDER BY id`;
    expect(rows.map(row => row.status)).toEqual(action === 'cancelled candidate'
      ? ['waitlist', 'cancelled'] : ['confirmed', 'waitlist']);
  });
});
