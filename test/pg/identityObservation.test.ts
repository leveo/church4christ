// Identity observations on PostgreSQL. The D1 side is in test/identityDb.test.ts.
import { afterAll, describe, expect, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { ensureActivePersonContactLink, upsertContactPoint, upsertIdentityObservation } from '../../src/lib/identityDb';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('identity observations (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  const id = 71_000;

  afterAll(async () => { await sql?.end(); });

  it.each([
    ['email', { email: 'observed@example.test' }, 'observed@example.test'],
    ['phone', { phone: '+13125550147' }, '+13125550147'],
  ] as const)('links an observation to the verified owner of its %s', async (kind, contact, value) => {
    const personId = id + (kind === 'email' ? 1 : 2);
    await sql.unsafe('INSERT INTO people(id,display_name,email) VALUES($1,$2,$3)', [personId, 'Observed', `observed-${kind}-login@example.test`]);
    const point = await upsertContactPoint(db, { kind, value });
    await ensureActivePersonContactLink(db, { personId, contactPointId: point.id, kind, source: 'test' });
    await sql.unsafe("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES($1,$2,'admin_review')", [point.id, personId]);
    const observed = await upsertIdentityObservation(db, {
      campusId: 1, source: 'signup', sourceKey: `typed-${kind}`, ...contact, candidates: [{ personId }],
    });
    expect(observed.outcome).toBe('matched');
    expect([...await sql.unsafe('SELECT status,linked_person_id FROM identity_observations WHERE id=$1', [observed.observationId])])
      .toEqual([{ status: 'linked', linked_person_id: personId }]);
  });
});
