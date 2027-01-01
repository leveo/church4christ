import type { AppDb } from '../../src/lib/appDb';

/** Give `personId` the confirmed address `email` since `since` (UTC SQL time), as sign-up or a change of address does. */
export async function ownAddress(db: AppDb, personId: number, email: string, since: string, method = 'email_link'): Promise<void> {
  const value = email.toLowerCase();
  await db.prepare(`INSERT INTO contact_points (kind, normalized_value, display_value) VALUES ('email', ?1, ?1)
    ON CONFLICT (kind, normalized_value) DO NOTHING`).bind(value).run();
  const contact = (await db.prepare(`SELECT id FROM contact_points WHERE kind = 'email' AND normalized_value = ?1`).bind(value).first<{ id: number }>())!.id;
  await db.prepare(`DELETE FROM verified_contact_owners WHERE contact_point_id = ?1`).bind(contact).run();
  const linked = await db.prepare(`SELECT id FROM person_contact_links WHERE person_id = ?1 AND contact_point_id = ?2 AND ended_at IS NULL`).bind(personId, contact).first();
  if (!linked) {
    await db.prepare(`INSERT INTO person_contact_links (person_id, contact_point_id, kind, source, is_primary) VALUES (?1, ?2, 'email', 'test', 0)`).bind(personId, contact).run();
  }
  await db.prepare(`INSERT INTO verified_contact_owners (contact_point_id, person_id, verification_method, verified_at) VALUES (?1, ?2, ?3, ?4)`)
    .bind(contact, personId, method, since).run();
}
