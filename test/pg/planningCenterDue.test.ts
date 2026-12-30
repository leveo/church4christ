import { afterAll, describe, expect, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { enqueueDuePlanningCenterSyncJobs } from '../../src/lib/planningCenterSync';
import { hasPg, pgClient } from './helpers';

// Per-file databases keep this global due scan independent of the 33-connection scheduler test.
describe.skipIf(!hasPg)('Planning Center due selection (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);

  afterAll(async () => { await sql?.end(); });

  it('filters due rows before the PostgreSQL batch limit, including an invalid timestamp', async () => {
    const connections: number[] = [];
    for (let index = 0; index < 34; index += 1) {
      const campusId = 2_000 + index;
      const connectionId = 1_781_000_000 + index;
      connections.push(connectionId);
      await sql.unsafe(`INSERT INTO campuses(id,slug,name) VALUES($1,$2,$3)`, [campusId, `pco-pg-due-${campusId}`, `PCO PG Due ${campusId}`]);
      await sql.unsafe(`INSERT INTO planning_center_connections(id,campus_id,base_url,organization_id,state,last_success_at)
        VALUES($1,$2,'https://api.planningcenteronline.com',$3,'active','2031-02-01 00:30:00')`, [connectionId, campusId, String(connectionId)]);
    }
    await sql.unsafe(`UPDATE planning_center_connections SET last_success_at='2031-01-01 00:00:00' WHERE id=$1`, [connections[32]]);
    await sql.unsafe(`UPDATE planning_center_connections SET last_success_at='not-a-timestamp' WHERE id=$1`, [connections[33]]);

    expect(await enqueueDuePlanningCenterSyncJobs(db, new Date('2031-02-01T01:00:00Z'))).toBe(2);
    expect(Number((await sql.unsafe(`SELECT count(*) AS n FROM planning_center_sync_jobs WHERE connection_id IN ($1,$2)`, [connections[32], connections[33]]))[0].n)).toBe(4);
    expect(Number((await sql.unsafe(`SELECT count(*) AS n FROM planning_center_sync_jobs WHERE connection_id BETWEEN $1 AND $2`, [connections[0], connections[31]]))[0].n)).toBe(0);
  });
});
