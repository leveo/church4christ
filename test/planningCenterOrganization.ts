import type { AppDb } from '../src/lib/appDb';

/** Planning Center's answer about the token's organization: the one of the connection that is synchronizing now. */
export async function organizationAnswer(db: AppDb, url: string): Promise<Response | null> {
  if (new URL(url).pathname !== '/people/v2') return null;
  const id = await db.prepare(`SELECT c.organization_id FROM planning_center_connections c JOIN planning_center_sync_jobs j ON j.connection_id=c.id
    WHERE j.state='running' ORDER BY j.updated_at DESC LIMIT 1`).first<string>('organization_id');
  return Response.json({ data: { type: 'Organization', id, attributes: {} } });
}
