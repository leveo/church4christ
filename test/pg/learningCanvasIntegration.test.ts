import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppDb, AppStatement } from '../../src/lib/appDb';
import {
  disconnectCanvasConnection,
  mapSelectedCanvasCourse,
  unmapSelectedCanvasCourse,
} from '../../src/lib/learningCanvasAdmin';
import {
  beginCanvasOAuthState,
  claimCanvasOAuthState,
  completeCanvasOAuthState,
  encodeCanvasCredential,
} from '../../src/lib/learningCanvasAuth';
import { recoverCanvasDisconnectCleanup } from '../../src/lib/learningCanvasCleanup';
import {
  acceptCanvasLiveEvent,
  finishCanvasLiveEvent,
  type CanvasLiveEvent,
} from '../../src/lib/learningCanvasLiveEvents';
import { CANVAS_REQUIRED_SCOPES } from '../../src/lib/learningCanvasProvider';
import { encryptLearningCredential, importLearningCredentialKeyRing } from '../../src/lib/learningCredentials';
import { getLearningConnection, updateLearningConnection } from '../../src/lib/learningConnectionDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { hasPg, pgClient } from './helpers';

const NOW = Date.parse('2026-08-17T12:00:00.000Z');
const BASE_URL = 'https://canvas-pg.church.example';
const CLEANUP_BASE_URL = 'https://canvas-cleanup-pg.church.example';
const CRASH_CLEANUP_BASE_URL = 'https://canvas-crash-cleanup-pg.church.example';
const REDIRECT = 'https://church.example.test/admin/learning/canvas/callback';
const KEY_SECRET = JSON.stringify({
  currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(83))) },
});

function failFirstCanvasCleanupDelete(db: AppDb): AppDb {
  let mustFail = true;
  const wrap = (statement: AppStatement, cleanupDelete: boolean): AppStatement => ({
    bind(...values: unknown[]) { return wrap(statement.bind(...values), cleanupDelete); },
    first: <T = unknown>(column?: string) => statement.first<T>(column),
    all: <T = unknown>() => statement.all<T>(),
    async run<T = unknown>() {
      if (cleanupDelete && mustFail) {
        mustFail = false;
        throw new Error('injected_cleanup_delete_crash');
      }
      return statement.run<T>();
    },
  });
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return /^DELETE FROM learning_canvas_cleanup_tasks\b/u.test(sql.trim())
        ? wrap(statement, true) : statement;
    },
    batch: <T>(statements: AppStatement[]) => db.batch<T>(statements),
  };
}

describe.skipIf(!hasPg)('Canvas OAuth, mapping, and Live Events parity (real Postgres)', () => {
  const sqlA = hasPg ? pgClient() : (null as never);
  const sqlB = hasPg ? pgClient() : (null as never);
  let dbA: AppDb;
  let dbB: AppDb;

  beforeAll(async () => {
    dbA = new PgAdapter(sqlA);
    dbB = new PgAdapter(sqlB);
    await sqlA.unsafe(`
      INSERT INTO people(id,display_name,email)
        VALUES(28401,'PG Canvas Admin','pg-canvas@example.test');
      INSERT INTO campuses(id,slug,name) VALUES(28400,'pg-canvas-north','PG Canvas North');
      INSERT INTO learning_provider_connections
        (id,campus_id,provider,display_name,base_url,status,revision,created_by_person_id)
        VALUES(28402,28400,'canvas','PG Canvas','${BASE_URL}','pending',0,28401);
      INSERT INTO learning_programs(id,campus_id,slug,display_name)
        VALUES(28403,28400,'pg-canvas','PG Canvas Program');
    `);
  });

  afterAll(async () => {
    await sqlB?.end();
    await sqlA?.end();
  });

  it('runs one-time OAuth, authoritative CAS mapping, concurrent receipt claim, and unmap', async () => {
    const keyRing = await importLearningCredentialKeyRing(KEY_SECRET);
    const begun = await beginCanvasOAuthState(dbA, {
      connectionId: 28402, expectedRevision: 0, actorPersonId: 28401,
      sessionBinding: 'pg-canvas-session', baseUrl: BASE_URL, clientId: 'canvas-client',
      redirectUri: REDIRECT, keyRing, nowEpochMs: NOW,
      randomBytes: (size) => new Uint8Array(size).fill(size === 32 ? 91 : 92),
    });
    const claims = await Promise.allSettled([dbA, dbB].map((db) => claimCanvasOAuthState(db, {
      state: begun.state, sessionBinding: 'pg-canvas-session', actorPersonId: 28401,
      redirectUri: REDIRECT, baseUrl: BASE_URL, keyRing, nowEpochMs: NOW + 1,
    })));
    const winners = claims.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const claim = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof claimCanvasOAuthState>>>).value;
    await completeCanvasOAuthState(dbA, {
      claim,
      credential: {
        version: 1, accessToken: 'pg-canvas-access', refreshToken: 'pg-canvas-refresh',
        accessTokenExpiresAt: '2026-08-17T13:00:00.000Z', grantedScopes: CANVAS_REQUIRED_SCOPES,
      },
      keyRing,
      nowEpochMs: NOW + 2,
    });
    const fetcher = vi.fn(async (raw: RequestInfo | URL) => {
      expect(new URL(String(raw)).pathname).toBe('/api/v1/courses/901');
      return new Response(JSON.stringify({
        id: 901, name: 'Genesis 1', workflow_state: 'available',
        root_account_id: 'pg-root-1',
        created_at: '2026-08-01T00:00:00.000Z', updated_at: '2026-08-17T11:00:00.000Z',
      }));
    });
    const admin = {
      connectionId: 28402, clientId: 'canvas-client', clientSecret: 'canvas-secret',
      allowedOrigins: Object.freeze([BASE_URL]),
      keyRing, fetcher: fetcher as typeof fetch,
      signal: new AbortController().signal, now: () => NOW + 3,
    };
    await expect(mapSelectedCanvasCourse(dbA, {
      ...admin, externalCourseId: '901', programId: 28403, actorPersonId: 28401,
      expectedRevision: 2,
    })).resolves.toMatchObject({ connectionRevision: 3, externalCourseId: '901' });

    const event: CanvasLiveEvent = Object.freeze({
      sourceEventId: `sha256:${'p'.repeat(43)}`,
      rootAccountId: 'pg-root-1', sourceHostname: 'canvas-pg.church.example',
      externalCourseId: '901', eventName: 'assignment_updated',
      eventTime: '2026-08-17T11:59:59.000Z', receivedAt: '2026-08-17T12:00:00.000Z',
    });
    const receipts = await Promise.all([
      acceptCanvasLiveEvent(dbA, event), acceptCanvasLiveEvent(dbB, event),
    ]);
    expect(receipts.filter((receipt) => receipt.disposition === 'claimed')).toHaveLength(1);
    expect(receipts.filter((receipt) => receipt.disposition === 'in_progress')).toHaveLength(1);
    const receipt = receipts.find((value) => value.disposition === 'claimed')!;
    await finishCanvasLiveEvent(dbA, {
      receipt, outcome: 'succeeded', completedAt: '2026-08-17T12:00:01.000Z',
    });
    // None of this ran in a campus-scoped request, so each row had to take the connection's campus.
    for (const table of ['learning_provider_credentials', 'learning_courses',
      'learning_canvas_webhook_configs', 'learning_canvas_event_receipts']) {
      expect(await sqlA.unsafe(`SELECT DISTINCT campus_id FROM ${table} WHERE connection_id=28402`), table)
        .toEqual([{ campus_id: 28400 }]);
    }
    await expect(unmapSelectedCanvasCourse(dbA, {
      ...admin, externalCourseId: '901', actorPersonId: 28401, expectedRevision: 3,
    })).resolves.toEqual({ connectionId: 28402, connectionRevision: 4 });
  });

  it('keeps every Canvas private-state table RLS-enabled and browser-role inaccessible', async () => {
    expect(await sqlA.unsafe(`SELECT relname,relrowsecurity FROM pg_class
      WHERE relname IN ('learning_canvas_oauth_states','learning_canvas_webhook_configs',
        'learning_canvas_event_receipts','learning_canvas_cleanup_tasks')
      ORDER BY relname`)).toEqual([
      { relname: 'learning_canvas_cleanup_tasks', relrowsecurity: true },
      { relname: 'learning_canvas_event_receipts', relrowsecurity: true },
      { relname: 'learning_canvas_oauth_states', relrowsecurity: true },
      { relname: 'learning_canvas_webhook_configs', relrowsecurity: true },
    ]);
    expect(await sqlA.unsafe(`SELECT table_name,grantee,privilege_type
      FROM information_schema.table_privileges
      WHERE table_name LIKE 'learning_canvas_%' AND grantee IN ('PUBLIC','anon','authenticated')`)).toEqual([]);
    expect(await sqlA.unsafe(`SELECT column_name FROM information_schema.columns
      WHERE table_name='learning_canvas_event_receipts'
        AND column_name IN ('payload','body','grade','answer','comment','file_bytes')`)).toEqual([]);
  });

  it('keeps a Canvas issuer origin immutable through the real PostgreSQL adapter', async () => {
    await expect(updateLearningConnection(dbA, {
      connectionId: 28402, expectedRevision: 4, provider: 'canvas', displayName: 'PG Canvas renamed',
      baseUrl: 'https://attacker.example', actorPersonId: 28401,
    } as never)).resolves.toMatchObject({
      displayName: 'PG Canvas renamed', baseUrl: BASE_URL, revision: 5,
    });
    expect(await getLearningConnection(dbA, 28402, { includeDeleted: false })).toMatchObject({
      baseUrl: BASE_URL, revision: 5,
    });
  });

  it('keeps Postgres disconnect durable across provider outage and admits one concurrent recovery winner', async () => {
    await sqlA.unsafe(`INSERT INTO learning_provider_connections
      (id,provider,display_name,base_url,status,revision,created_by_person_id)
      VALUES(28502,'canvas','PG Canvas Cleanup','${CLEANUP_BASE_URL}','active',1,28401)`);
    const keyRing = await importLearningCredentialKeyRing(KEY_SECRET);
    const credential = await encryptLearningCredential(keyRing, {
      provider: 'canvas', connectionId: 28502,
      plaintext: encodeCanvasCredential({
        version: 1, accessToken: 'pg-cleanup-access', refreshToken: 'pg-cleanup-refresh',
        accessTokenExpiresAt: '2026-08-17T13:00:00.000Z', grantedScopes: CANVAS_REQUIRED_SCOPES,
      }), expiresAt: null,
    });
    await dbA.prepare(`INSERT INTO learning_provider_credentials
      (connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at)
      VALUES(28502,?1,?2,?3,?4,?5,NULL)`).bind(
      credential.ciphertext, credential.nonce, credential.algorithm,
      credential.keyVersion, credential.envelopeVersion,
    ).run();
    const unavailable = vi.fn(async () => new Response(null, { status: 503 }));
    await expect(disconnectCanvasConnection(dbA, {
      connectionId: 28502, expectedRevision: 1, actorPersonId: 28401,
      clientId: 'canvas-client', clientSecret: 'canvas-secret',
      allowedOrigins: Object.freeze([CLEANUP_BASE_URL]), keyRing,
      fetcher: unavailable as typeof fetch, signal: new AbortController().signal, now: () => NOW,
    })).resolves.toMatchObject({ status: 'disabled', revision: 2 });
    expect(await sqlA.unsafe(`SELECT
      (SELECT count(*)::int FROM learning_provider_credentials WHERE connection_id=28502) AS credentials,
      (SELECT count(*)::int FROM learning_canvas_cleanup_tasks WHERE connection_id=28502) AS cleanup`))
      .toEqual([{ credentials: 0, cleanup: 1 }]);

    const revoked = vi.fn(async () => new Response(null, { status: 204 }));
    const input = {
      connectionId: 28502, clientId: 'canvas-client', clientSecret: 'canvas-secret',
      allowedOrigins: Object.freeze([CLEANUP_BASE_URL]), keyRing, fetcher: revoked as typeof fetch,
      signal: new AbortController().signal, now: () => NOW + 1_000,
    };
    const recovered = await Promise.all([
      recoverCanvasDisconnectCleanup(dbA, input), recoverCanvasDisconnectCleanup(dbB, input),
    ]);
    expect(recovered.reduce((sum, result) => sum + result.selected, 0)).toBe(1);
    expect(recovered.reduce((sum, result) => sum + result.cleaned, 0)).toBe(1);
    expect(revoked).toHaveBeenCalledOnce();
    expect(await sqlA.unsafe(`SELECT count(*)::int AS cleanup
      FROM learning_canvas_cleanup_tasks WHERE connection_id=28502`)).toEqual([{ cleanup: 0 }]);
  });

  it('finishes Postgres cleanup after revoke succeeds and deleting the outbox crashes', async () => {
    await sqlA.unsafe(`INSERT INTO learning_provider_connections
      (id,provider,display_name,base_url,status,revision,created_by_person_id)
      VALUES(28602,'canvas','PG Canvas Crash Cleanup','${CRASH_CLEANUP_BASE_URL}','active',1,28401)`);
    const keyRing = await importLearningCredentialKeyRing(KEY_SECRET);
    const credential = await encryptLearningCredential(keyRing, {
      provider: 'canvas', connectionId: 28602,
      plaintext: encodeCanvasCredential({
        version: 1, accessToken: 'pg-crash-access', refreshToken: 'pg-crash-refresh',
        accessTokenExpiresAt: '2026-08-17T13:00:00.000Z', grantedScopes: CANVAS_REQUIRED_SCOPES,
      }), expiresAt: null,
    });
    await dbA.prepare(`INSERT INTO learning_provider_credentials
      (connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at)
      VALUES(28602,?1,?2,?3,?4,?5,NULL)`).bind(
      credential.ciphertext, credential.nonce, credential.algorithm,
      credential.keyVersion, credential.envelopeVersion,
    ).run();
    const methods: string[] = [];
    let revokes = 0;
    let refreshes = 0;
    const fetcher = vi.fn(async (_raw: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      methods.push(method);
      if (method === 'DELETE') {
        revokes += 1;
        return new Response(null, { status: revokes === 1 ? 204 : revokes === 2 ? 401 : 400 });
      }
      refreshes += 1;
      expect(new URLSearchParams(String(init?.body)).get('refresh_token')).toBe('pg-crash-refresh');
      if (refreshes === 1) {
        expect(new URLSearchParams(String(init?.body)).get('client_secret')).toBe('stale-secret');
        return new Response(JSON.stringify({ error: 'invalid_client' }), {
          status: 401, headers: { 'content-type': 'application/json' },
        });
      }
      expect(new URLSearchParams(String(init?.body)).get('client_secret')).toBe('canvas-secret');
      return new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    });
    const cleanup = {
      connectionId: 28602, clientId: 'canvas-client', clientSecret: 'canvas-secret',
      allowedOrigins: Object.freeze([CRASH_CLEANUP_BASE_URL]), keyRing, fetcher: fetcher as typeof fetch,
      signal: new AbortController().signal, now: () => NOW + 1_000,
    };
    await expect(disconnectCanvasConnection(failFirstCanvasCleanupDelete(dbA), {
      ...cleanup, expectedRevision: 1, actorPersonId: 28401, now: () => NOW,
    })).resolves.toMatchObject({ status: 'disabled', revision: 2 });
    expect(await sqlA.unsafe(`SELECT count(*)::int AS cleanup
      FROM learning_canvas_cleanup_tasks WHERE connection_id=28602`)).toEqual([{ cleanup: 1 }]);
    await expect(recoverCanvasDisconnectCleanup(dbA, {
      ...cleanup, clientSecret: 'stale-secret',
    })).resolves.toEqual({ selected: 1, cleaned: 0, pending: 1 });
    expect(await sqlA.unsafe(`SELECT count(*)::int AS cleanup
      FROM learning_canvas_cleanup_tasks WHERE connection_id=28602`)).toEqual([{ cleanup: 1 }]);
    const recovered = await Promise.all([
      recoverCanvasDisconnectCleanup(dbA, cleanup), recoverCanvasDisconnectCleanup(dbB, cleanup),
    ]);
    expect(recovered.reduce((sum, result) => sum + result.selected, 0)).toBe(1);
    expect(recovered.reduce((sum, result) => sum + result.cleaned, 0)).toBe(1);
    expect(methods).toEqual(['DELETE', 'DELETE', 'POST', 'DELETE', 'POST']);
    expect(await sqlA.unsafe(`SELECT count(*)::int AS cleanup
      FROM learning_canvas_cleanup_tasks WHERE connection_id=28602`)).toEqual([{ cleanup: 0 }]);
    expect(await sqlA.unsafe(`SELECT count(*)::int AS credentials
      FROM learning_provider_credentials WHERE connection_id=28602`)).toEqual([{ credentials: 0 }]);
  });
});
