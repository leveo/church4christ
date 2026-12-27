// Member-portal seed coverage against a fresh Postgres schema. The portal-only
// tables deliberately have no D1 migration, so this test exercises the real
// db:seed:supabase path rather than the portable dev-seed D1 harness.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('member portal demo seed (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);

  beforeAll(async () => {
    execFileSync('node', ['scripts/db/seed-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });
  });

  afterAll(async () => {
    await sql?.end();
  });

  it('seeds expenses that add up, use budget codes, and wait for the right people', async () => {
    const requests = await sql.unsafe<{ id: number; status: string; total: string; items: string; coded: boolean }[]>(`
      SELECT r.id, r.status, r.total_cents AS total, SUM(i.amount_cents) AS items, BOOL_AND(b.id IS NOT NULL) AS coded
      FROM expense_requests r JOIN expense_items i ON i.request_id = r.id
      LEFT JOIN expense_budget_lines b ON b.year = r.budget_year AND b.code = i.line_code
      GROUP BY r.id ORDER BY r.id`);
    expect(requests.map((r) => r.status)).toEqual(['paid', 'approved', 'pending', 'paid']);
    for (const r of requests) {
      expect(Number(r.items), `request ${r.id}`).toBe(Number(r.total));
      expect(r.coded, `request ${r.id}`).toBe(true);
    }
    const waiting = await sql.unsafe<{ request_id: number; person_id: number }[]>("SELECT request_id, person_id FROM expense_approvals WHERE status = 'pending'");
    expect(waiting).toEqual([{ request_id: 3, person_id: 8 }]);
  });

  it('seeds a group-file record, event administrators, and moderated prayer scopes', async () => {
    const [file] = await sql.unsafe<{
      group_id: number;
      uploaded_by: number;
      file_name: string;
      r2_key: string;
      content_type: string;
    }[]>('SELECT group_id, uploaded_by, file_name, r2_key, content_type FROM group_files');
    expect(file).toMatchObject({
      group_id: 1,
      uploaded_by: 8,
      file_name: 'young-adults-welcome.pdf',
      r2_key: 'group-files/1/demo-young-adults-welcome.pdf',
      content_type: 'application/pdf',
    });

    const eventAdmins = await sql.unsafe<{ reg_event_id: number; person_id: number }[]>(
      'SELECT reg_event_id, person_id FROM event_admins ORDER BY reg_event_id, person_id',
    );
    expect(eventAdmins).toEqual([
      { reg_event_id: 900, person_id: 2 },
      { reg_event_id: 910, person_id: 7 },
    ]);

    const scopes = await sql.unsafe<{ scope: string; status: string }[]>(
      'SELECT scope, status FROM prayer_items WHERE deleted_at IS NULL ORDER BY id',
    );
    expect(scopes).toEqual([
      { scope: 'church', status: 'approved' },
      { scope: 'group', status: 'pending' },
      { scope: 'event', status: 'pending' },
      { scope: 'private', status: 'approved' },
    ]);
  });
});
