import { expect, it, vi } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { organizationAnswer } from './planningCenterOrganization';
import { enqueuePlanningCenterSyncJob, runPlanningCenterSyncPass } from '../src/lib/planningCenterSync';

export function planningCenterRecovery(db: AppDb) {
  it('keeps the second page across expired authorization and provider failure', async () => {
    const credentials = {
      IDENTITY_SOURCE_KEY_SECRET: 'local-test-stable-source-key-at-least-thirty-two-characters',
      IDENTITY_SOURCE_KEY_ID: 'v1',
      PLANNING_CENTER_CLIENT_ID: 'client_test',
      PLANNING_CENTER_SECRET: 'secret_test',
      PLANNING_CENTER_USER_AGENT: 'Test <https://church.example/contact>',
      PLANNING_CENTER_WEBHOOK_SECRET: 'planning-center-webhook-secret-test',
    };
    const base = 'https://api.planningcenteronline.com';
    const next = base + '/people/v2/people?offset=1';
    const page = (id: string, next: string | null) => Response.json({
      data: [{ type: 'Person', id, attributes: { first_name: 'Test', last_name: id, email: id + '@example.test' } }],
      included: [], links: { next },
    });
    const responses = [page('6001', next), new Response(null, { status: 401 }), new Response(null, { status: 503 }), page('6002', null)];
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/person_mergers')) return Response.json({ data: [], links: { next: null } });
      const organization = await organizationAnswer(db, url);
      if (organization) return organization;
      requests.push(url);
      return responses.shift()!;
    });
    try {
      await db.prepare("INSERT INTO planning_center_connections(id,campus_id,base_url,organization_id,state) VALUES(731,1,?1,'731','active')").bind(base).run();
      await enqueuePlanningCenterSyncJob(db, { connectionId: 731, stream: 'people' });
      const job = () => db.prepare("SELECT state,cursor,last_error_code,lease_token_hash FROM planning_center_sync_jobs WHERE connection_id=731 AND stream='people'").first();
      const mappings = async () => (await db.prepare('SELECT provider_person_id FROM planning_center_person_mappings WHERE connection_id=731 ORDER BY provider_person_id').all()).results;
      await runPlanningCenterSyncPass(credentials, db);
      expect(await job()).toMatchObject({ state: 'pending', cursor: next });
      for (const status of [401, 503]) {
        await runPlanningCenterSyncPass(credentials, db);
        expect(await job(), String(status)).toEqual({ state: 'failed', cursor: next, last_error_code: 'sync_failed', lease_token_hash: null });
        expect(await mappings()).toEqual([{ provider_person_id: '6001' }]);
      }
      await runPlanningCenterSyncPass(credentials, db);
      expect(await job()).toMatchObject({ state: 'succeeded', cursor: null, last_error_code: null });
      expect(await mappings()).toEqual([{ provider_person_id: '6001' }, { provider_person_id: '6002' }]);
      expect(requests.slice(1)).toEqual([next, next, next]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
