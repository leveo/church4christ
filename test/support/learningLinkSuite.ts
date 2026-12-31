// Who may see whose coursework, checked against a real database and a made-up Classroom.
// Runs unchanged on D1 (test/learningLinks.test.ts) and PostgreSQL (test/pg/learningLinks.test.ts).
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { encryptLearningCredential, importLearningCredentialKeyRing } from '../../src/lib/learningCredentials';
import {
  LearningIdentityConflictError,
  LearningPersistenceError,
  linkLearningIdentity,
  type LearningIdentityRecord,
} from '../../src/lib/learningDb';
import { encodeGoogleCredential, GOOGLE_CLASSROOM_SCOPES } from '../../src/lib/learningGoogleAuth';
import {
  listGoogleClassroomCourseOptions, mapSelectedGoogleClassroomCourse, unmapSelectedGoogleClassroomCourse,
} from '../../src/lib/learningGoogleAdmin';
import { listCanvasCourseOptions, mapSelectedCanvasCourse, unmapSelectedCanvasCourse } from '../../src/lib/learningCanvasAdmin';
import { listGoogleClassroomRegistrationsDue } from '../../src/lib/learningGooglePubSub';
import { GOOGLE_RESOURCE_ORIGINS } from '../../src/lib/learningProviderUrls';
import { LearningSyncPausedError } from '../../src/lib/learningSync';
import { reconcileGoogleClassroomCourse } from '../../src/lib/learningGoogleReconcile';
import { listLearningCoursesForLearner } from '../../src/lib/learningLearnerDb';
import {
  createLearningStaffProgram,
  getLearningSetupState,
  getLearningStaffCourse,
  learningProgramName,
  listLearningStaffLinks,
  listLearningStaffPrograms,
  renameLearningProgram,
  searchLearningPeople,
  setLearningProgramStatus,
  suggestLearningPeople,
  unlinkLearningIdentity,
  type LearningStaffCourse,
} from '../../src/lib/learningStaffDb';
import {
  LEARNING_SYNC_RUN_LIMITS, listLearningAdminSyncCourses, listLearningSyncTargets, reconcileLearningProviderCourse, type LearningSynchronizationEnv,
} from '../../src/lib/learningSyncOrchestration';
import { hasOlderLearningStatus } from '../../src/lib/learningLearnerUi';
import { encodeCanvasCredential } from '../../src/lib/learningCanvasAuth';
import { CANVAS_EARLIER_SCOPES, CANVAS_REQUIRED_SCOPES } from '../../src/lib/learningCanvasProvider';
import { reconcileCanvasCourse } from '../../src/lib/learningCanvasReconcile';
import { mapLearningCourse } from '../../src/lib/learningDb';
import { FakeCanvas } from './fakeCanvas';
import { FakeClassroom, type FakeCourse } from './fakeClassroom';

const KEY_SECRET = JSON.stringify({
  currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(31))) },
});
const CLIENT = { clientId: 'client.apps.googleusercontent.com', clientSecret: 'made-up-client-secret' };
const STAFF = 610_001;
const NORTH = 610_002;
/** What one manual or scheduled run may use, both attempts together. */
const PAGES = LEARNING_SYNC_RUN_LIMITS.googleMaxPagesPerAttempt * LEARNING_SYNC_RUN_LIMITS.maxAttempts;

export function learningLinkSuite(openDb: () => AppDb): void {
  let db: AppDb;
  let nextId = 611_000;
  const classroom = new FakeClassroom();

  const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
  const rows = async (sql: string, ...values: unknown[]) => (
    (await db.prepare(sql).bind(...values).all<Record<string, unknown>>()).results
  );
  const count = async (sql: string, ...values: unknown[]) => Number((await rows(sql, ...values))[0].n);

  /** The Person trigger adds the campus membership, exactly as in the application. */
  async function person(name: string, campusId = 1, email = `person-${nextId}@example.test`): Promise<number> {
    const id = nextId += 1;
    await run('INSERT INTO people (id,display_name,email,role,home_campus_id) VALUES (?1,?2,?3,?4,?5)',
      id, name, email, 'member', campusId);
    return id;
  }

  async function connection(campusId = 1): Promise<number> {
    const id = nextId += 1;
    await run(`INSERT INTO learning_provider_connections
      (id,campus_id,provider,display_name,base_url,status,revision) VALUES (?1,?2,'google_classroom','Classroom',NULL,'active',1)`,
    id, campusId);
    const envelope = await encryptLearningCredential(await importLearningCredentialKeyRing(KEY_SECRET), {
      provider: 'google_classroom', connectionId: id, expiresAt: null,
      plaintext: encodeGoogleCredential({
        version: 1, accessToken: 'made-up-access', refreshToken: 'made-up-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshTokenExpiresAt: null,
        grantedScopes: GOOGLE_CLASSROOM_SCOPES,
      }),
    });
    await run(`INSERT INTO learning_provider_credentials
      (campus_id,connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at)
      VALUES (?1,?2,?3,?4,?5,?6,?7,NULL)`, campusId, id, envelope.ciphertext, envelope.nonce,
    envelope.algorithm, envelope.keyVersion, envelope.envelopeVersion);
    return id;
  }

  async function mapCourse(connectionId: number, external: string, campusId = 1): Promise<LearningStaffCourse> {
    const scoped = scopeDatabase(db, campusId);
    const program = await createLearningStaffProgram(scoped, { displayName: 'Sunday School', actorPersonId: STAFF });
    const revision = Number((await rows('SELECT revision FROM learning_provider_connections WHERE id=?1', connectionId))[0].revision);
    const mapped = await mapSelectedGoogleClassroomCourse(scoped, {
      connectionId, ...CLIENT, keyRing: await importLearningCredentialKeyRing(KEY_SECRET), fetcher: classroom.fetch,
      nowEpochMs: Date.now(), externalCourseId: external, programId: program.programId, actorPersonId: STAFF,
      expectedRevision: revision, pushTopicName: null,
    });
    return (await getLearningStaffCourse(scoped, mapped.courseId))!;
  }

  async function canvasCourse(canvas: FakeCanvas, external: string, scopes: readonly string[] = CANVAS_REQUIRED_SCOPES) {
    const connectionId = nextId += 1;
    await run(`INSERT INTO learning_provider_connections (id,campus_id,provider,display_name,base_url,status,revision)
      VALUES (?1,1,'canvas','Canvas',?2,'active',1)`, connectionId, canvas.origin);
    const envelope = await encryptLearningCredential(await importLearningCredentialKeyRing(KEY_SECRET), {
      provider: 'canvas', connectionId, expiresAt: null,
      plaintext: encodeCanvasCredential({
        version: 1, accessToken: 'made-up-access', refreshToken: 'made-up-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        grantedScopes: scopes as typeof CANVAS_REQUIRED_SCOPES,
      }),
    });
    await run(`INSERT INTO learning_provider_credentials
      (campus_id,connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at)
      VALUES (1,?1,?2,?3,?4,?5,?6,NULL)`, connectionId, envelope.ciphertext, envelope.nonce,
    envelope.algorithm, envelope.keyVersion, envelope.envelopeVersion);
    const program = await createLearningStaffProgram(scopeDatabase(db, 1), { displayName: 'Canvas', actorPersonId: STAFF });
    const mapped = await mapLearningCourse(db, {
      programId: program.programId,
      course: {
        connectionId, provider: 'canvas', externalCourseId: external, displayName: 'Canvas',
        launchUrl: `${canvas.origin}/courses/${external}`, lifecycleState: 'active', providerUpdatedAt: null, lastSyncedAt: null,
      },
      urlPolicy: {
        connectionId, provider: 'canvas', baseUrl: canvas.origin,
        providerLaunchOrigins: [canvas.origin], providerFileOrigins: [canvas.origin], externalLinkOrigins: [canvas.origin],
      },
    });
    return { connectionId, courseId: mapped.courseId };
  }

  const syncCanvas = async (
    canvas: FakeCanvas, connectionId: number, externalCourseId: string, trigger: 'manual' | 'notification' = 'manual',
  ) => reconcileCanvasCourse(db, {
    connectionId, externalCourseId, trigger, clientId: 'canvas-client', clientSecret: 'made-up-secret',
    allowedOrigins: Object.freeze([canvas.origin]), keyRing: await importLearningCredentialKeyRing(KEY_SECRET), fetcher: canvas.fetch,
    now: Date.now, signal: new AbortController().signal, maxProviderPages: PAGES,
  });

  function course(students: number, assignments = 1): FakeCourse {
    const created = classroom.addCourse(`course-${nextId += 1}`, 'Genesis');
    created.teachers.push({ id: `teacher-${created.id}`, name: 'Teacher', email: 'teacher@example.test' });
    for (let index = 1; index <= students; index += 1) {
      created.students.push({ id: `${created.id}-s${index}`, name: `Student ${index}`, email: `s${index}@example.test` });
    }
    for (let index = 1; index <= assignments; index += 1) created.work.set(`w${index}`, `Assignment ${index}`);
    return created;
  }

  function turnIn(target: FakeCourse, student: number, work = 1): void {
    target.submissions.set(`w${work}/${target.id}-s${student}`, { state: 'TURNED_IN', at: '2026-08-17T12:00:00.000Z' });
  }

  async function sync(target: LearningStaffCourse, fetcher: typeof classroom.fetch = classroom.fetch) {
    return reconcileGoogleClassroomCourse(db, {
      connectionId: target.connectionId, externalCourseId: target.externalCourseId, trigger: 'manual', ...CLIENT,
      keyRing: await importLearningCredentialKeyRing(KEY_SECRET), fetcher, now: Date.now,
      signal: new AbortController().signal, maxProviderPages: PAGES,
    });
  }

  const link = (target: LearningStaffCourse, externalUserId: string, personId: number) => linkLearningIdentity(db, {
    connectionId: target.connectionId, provider: 'google_classroom', externalUserId, personId, actorPersonId: STAFF,
  });
  /** The link version that the Participants page puts into the form of this person. */
  const shownVersion = async (target: LearningStaffCourse, personId: number) => (
    (await listLearningStaffLinks(db, target)).find((row) => row.personId === personId)?.version ?? 0
  );
  const unlink = async (target: LearningStaffCourse, shown: LearningIdentityRecord, version?: number) => unlinkLearningIdentity(db, {
    connectionId: target.connectionId, identityLinkId: shown.identityLinkId,
    externalUserId: shown.externalUserId, personId: shown.personId,
    version: version ?? await shownVersion(target, shown.personId), actorPersonId: STAFF,
  });

  /** What one member sees: their course ids and the status of each assignment. */
  async function sees(personId: number, campusId = 1): Promise<readonly string[]> {
    const courses = await listLearningCoursesForLearner(scopeDatabase(db, campusId), {
      personId, nowEpochMs: Date.now(),
    });
    return courses.flatMap((item) => [
      `course:${item.courseId}`,
      ...item.activities.map((activity) => `${activity.title}:${activity.submission?.status ?? 'none'}`),
    ]);
  }

  beforeAll(async () => {
    db = openDb();
    await run("INSERT INTO campuses (id,slug,name) VALUES (?1,'north-links','North')", NORTH);
    await run("INSERT INTO people (id,display_name,email,role) VALUES (?1,'Staff','staff-links@example.test','admin')", STAFF);
  });

  describe('programs', () => {
    it('creates, renames, archives and restores within one campus only', async () => {
      const here = scopeDatabase(db, 1);
      const north = scopeDatabase(db, NORTH);
      const program = await createLearningStaffProgram(here, { displayName: 'Bible Class', actorPersonId: STAFF });
      // The same name is fine in another campus, and neither campus sees the other's.
      const other = await createLearningStaffProgram(north, { displayName: 'Bible Class', actorPersonId: STAFF });
      expect((await listLearningStaffPrograms(north)).map((row) => row.programId)).toEqual([other.programId]);
      expect(await renameLearningProgram(north, {
        programId: program.programId, displayName: 'Taken over', actorPersonId: STAFF,
      })).toBe(false);
      expect(await setLearningProgramStatus(north, {
        programId: program.programId, status: 'archived', actorPersonId: STAFF,
      })).toBe(false);
      expect(await renameLearningProgram(here, {
        programId: program.programId, displayName: 'Bible Class 2026', actorPersonId: STAFF,
      })).toBe(true);
      expect(await setLearningProgramStatus(here, {
        programId: program.programId, status: 'archived', actorPersonId: STAFF,
      })).toBe(true);
      expect((await listLearningStaffPrograms(here)).find((row) => row.programId === program.programId))
        .toEqual({ programId: program.programId, displayName: 'Bible Class 2026', status: 'archived', courseCount: 0 });
      expect(await setLearningProgramStatus(here, {
        programId: program.programId, status: 'active', actorPersonId: STAFF,
      })).toBe(true);
    });

    it('accepts names in any language and rejects empty, oversized and control-character names', () => {
      expect(learningProgramName('  主日学  ')).toBe('主日学');
      for (const bad of ['', '   ', 'x'.repeat(201), 'a\u0000b', null]) expect(learningProgramName(bad)).toBeNull();
    });

    it('hides an archived program from its members and from synchronization until it is restored', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Archive Learner');
      await link(mapped, `${target.id}-s1`, learner);
      await sync(mapped);
      expect(await sees(learner)).toHaveLength(2);
      const programId = Number((await rows('SELECT program_id FROM learning_courses WHERE id=?1', mapped.courseId))[0].program_id);
      await setLearningProgramStatus(db, { programId, status: 'archived', actorPersonId: STAFF });
      expect(await sees(learner)).toEqual([]);
      expect(await listLearningSyncTargets(db, { courseId: mapped.courseId, limit: 1 })).toEqual([]);
      await setLearningProgramStatus(db, { programId, status: 'active', actorPersonId: STAFF });
      expect(await sees(learner)).toHaveLength(2);
    });
  });

  describe('linking', () => {
    it('shows each linked member only their own work in a normal class, and stores nobody else', async () => {
      const target = course(15, 12);
      const mapped = await mapCourse(await connection(), target.id);
      const learners = await Promise.all([1, 2, 3, 4, 5].map((index) => person(`Learner ${index}`)));
      for (const [index, learner] of learners.entries()) await link(mapped, `${target.id}-s${index + 1}`, learner);
      for (let student = 1; student <= 15; student += 1) for (let work = 1; work <= 12; work += 1) {
        if ((student + work) % 2 === 0) turnIn(target, student, work);
      }
      await expect(sync(mapped)).resolves.toMatchObject({ status: 'succeeded' });
      for (const [index, learner] of learners.entries()) {
        const seen = await sees(learner);
        expect(seen).toHaveLength(13);
        for (let work = 1; work <= 12; work += 1) {
          expect(seen).toContain(`Assignment ${work}:${(index + 1 + work) % 2 === 0 ? 'submitted' : 'not_submitted'}`);
        }
      }
      expect(await sees(await person('Not Linked'))).toEqual([]);
      expect(await count('SELECT COUNT(*) AS n FROM learning_enrollments WHERE course_id=?1', mapped.courseId)).toBe(5);
      expect(await count('SELECT COUNT(*) AS n FROM learning_identity_links WHERE connection_id=?1', mapped.connectionId)).toBe(5);
    });

    it('reads a class of 230 page by page, up to the member on the last page', async () => {
      const large = course(230);
      turnIn(large, 230);
      const mapped = await mapCourse(await connection(), large.id);
      const last = await person('On the last page');
      await link(mapped, `${large.id}-s230`, last);
      await expect(sync(mapped)).resolves.toMatchObject({ status: 'succeeded' });
      expect(await sees(last)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
      expect(await count('SELECT COUNT(*) AS n FROM learning_enrollments WHERE course_id=?1', mapped.courseId)).toBe(1);
    });

    it('reads the whole class at once only when one read per linked learner does not fit', async () => {
      const few = course(230, 60);
      const mappedFew = await mapCourse(await connection(), few.id);
      for (const index of [1, 2, 230]) await link(mappedFew, `${few.id}-s${index}`, await person(`Few ${index}`));
      classroom.submissionReads.length = 0;
      await sync(mappedFew);
      expect([...classroom.submissionReads].sort()).toEqual([1, 2, 230].map((index) => `${few.id}-s${index}`).sort());
    });

    it('keeps one account to one person within a connection and never overwrites a link', async () => {
      const target = course(2);
      const mapped = await mapCourse(await connection(), target.id);
      const first = await person('First');
      const second = await person('Second');
      const created = await link(mapped, `${target.id}-s1`, first);
      await expect(link(mapped, `${target.id}-s1`, second)).rejects.toBeInstanceOf(LearningIdentityConflictError);
      await expect(link(mapped, `${target.id}-s2`, first)).rejects.toBeInstanceOf(LearningIdentityConflictError);
      // Submitting the same form twice is harmless and is recorded once.
      expect(await link(mapped, `${target.id}-s1`, first)).toEqual(created);
      expect(await rows(`SELECT external_user_id,person_id FROM learning_identity_links WHERE connection_id=?1`, mapped.connectionId))
        .toEqual([{ external_user_id: `${target.id}-s1`, person_id: first }]);
      expect(await rows(`SELECT event_type,actor_person_id,campus_id FROM identity_audit_events WHERE subject_person_id=?1`, first))
        .toEqual([{ event_type: 'learning_identity_linked', actor_person_id: STAFF, campus_id: 1 }]);
      expect(await count('SELECT COUNT(*) AS n FROM identity_audit_events WHERE subject_person_id=?1', second)).toBe(0);
    });

    it('settles two staff members choosing different people at the same moment', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const people = [await person('Race One'), await person('Race Two')];
      const outcomes = await Promise.allSettled(people.map((id) => link(mapped, `${target.id}-s1`, id)));
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(await count('SELECT COUNT(*) AS n FROM learning_identity_links WHERE connection_id=?1', mapped.connectionId)).toBe(1);
      expect(await count(`SELECT COUNT(*) AS n FROM identity_audit_events
        WHERE event_type='learning_identity_linked' AND subject_person_id IN (?1,?2)`, people[0], people[1])).toBe(1);
    });

    it('refuses deleted, inactive, merged and other-campus people', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const survivor = await person('Survivor');
      const deleted = await person('Deleted Person');
      const inactive = await person('Inactive Person');
      const merged = await person('Merged Person');
      const northern = await person('Northern Person', NORTH);
      await run("UPDATE people SET deleted_at='2026-08-01 00:00:00' WHERE id=?1", deleted);
      await run('UPDATE people SET active=0 WHERE id=?1', inactive);
      await run("UPDATE people SET identity_state='merged',merged_into_person_id=?1 WHERE id=?2", survivor, merged);
      for (const id of [deleted, inactive, merged, northern, 999_999_999]) {
        await expect(link(mapped, `${target.id}-s1`, id)).rejects.toBeInstanceOf(LearningPersistenceError);
      }
      expect((await searchLearningPeople(db, { connectionId: mapped.connectionId, query: 'Person' }))
        .map((row) => row.personId).filter((id) => [deleted, inactive, merged, northern].includes(id))).toEqual([]);
      expect(await count('SELECT COUNT(*) AS n FROM learning_identity_links WHERE connection_id=?1', mapped.connectionId)).toBe(0);
    });

    it("keeps another campus's course, people and links out of reach", async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Home Learner');
      const created = await link(mapped, `${target.id}-s1`, learner);
      await sync(mapped);
      const north = scopeDatabase(db, NORTH);
      const northern = await person('Northern Learner', NORTH);
      expect(await getLearningStaffCourse(north, mapped.courseId)).toBeNull();
      expect(await listLearningStaffLinks(north, mapped)).toEqual([]);
      expect(await searchLearningPeople(north, { connectionId: mapped.connectionId, query: 'Learner' })).toEqual([]);
      expect(await unlinkLearningIdentity(north, {
        connectionId: mapped.connectionId, identityLinkId: created.identityLinkId,
        externalUserId: created.externalUserId, personId: created.personId, version: 0, actorPersonId: STAFF,
      })).toBeNull();
      await expect(linkLearningIdentity(north, {
        connectionId: mapped.connectionId, provider: 'google_classroom', externalUserId: 'other', personId: northern,
      })).rejects.toBeInstanceOf(LearningPersistenceError);
      expect(await sees(northern, NORTH)).toEqual([]);
      expect(await sees(learner)).toHaveLength(2);
    });

    it('writes every row of a second campus under that campus', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(NORTH), target.id, NORTH);
      const learner = await person('North Member', NORTH);
      turnIn(target, 1);
      await link(mapped, `${target.id}-s1`, learner);
      await sync(mapped);
      expect(await sees(learner, NORTH)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
      for (const table of ['learning_identity_links', 'learning_enrollments', 'learning_courses', 'learning_activity_events', 'learning_sync_runs']) {
        expect(await rows(`SELECT DISTINCT campus_id FROM ${table} WHERE connection_id=?1`, mapped.connectionId))
          .toEqual([{ campus_id: NORTH }]);
      }
    });
  });

  describe('suggestions', () => {
    async function ownEmail(personId: number, email: string, method: string): Promise<void> {
      await run('DELETE FROM verified_contact_owners WHERE person_id=?1', personId);
      const existing = await rows("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1", email);
      if (existing.length === 0) await run("INSERT INTO contact_points (kind,normalized_value,display_value) VALUES ('email',?1,?1)", email);
      const [{ id }] = await rows("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1", email);
      await run(`INSERT INTO person_contact_links (person_id,contact_point_id,kind,source) VALUES (?1,?2,'email','test')
        ON CONFLICT DO NOTHING`, personId, id);
      await run(`INSERT INTO verified_contact_owners (contact_point_id,person_id,verified_at,verification_method)
        VALUES (?1,?2,datetime('now'),?3)`, id, personId, method);
    }

    it('suggests only a verified owner who is still free, never a copied address or a name', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const verified = await person('Verified', 1, 'verified-owner@example.test');
      const legacy = await person('Legacy', 1, 'legacy-owner@example.test');
      await person('Student 1', 1, 'same-name@example.test');
      await ownEmail(verified, 'verified-owner@example.test', 'email_link');
      await ownEmail(legacy, 'legacy-owner@example.test', 'legacy_unique');
      const suggest = async (...emails: string[]) => [...(await suggestLearningPeople(db, db, {
        connectionId: mapped.connectionId, emails,
      }))].map(([email, found]) => [email, found.personId]);
      expect(await suggest('verified-owner@example.test', 'legacy-owner@example.test', 'same-name@example.test'))
        .toEqual([['verified-owner@example.test', verified]]);
      await link(mapped, `${target.id}-s1`, verified);
      expect(await suggest('verified-owner@example.test')).toEqual([]);
    });

    it('suggests nobody for an address that a family shares', async () => {
      const mapped = await mapCourse(await connection(), course(1).id);
      const address = 'shared-family@example.test';
      const parent = await person('Parent', 1, address);
      const child = await person('Child', 1, 'child-of-family@example.test');
      await ownEmail(parent, address, 'email_link');
      const suggested = async () => (await suggestLearningPeople(db, db, { connectionId: mapped.connectionId, emails: [address] })).size;
      expect(await suggested()).toBe(1);
      const [{ id: contact }] = await rows("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1", address);
      await run("INSERT INTO person_contact_links (person_id,contact_point_id,kind,source) VALUES (?1,?2,'email','test')", child, contact);
      expect(await suggested()).toBe(0);
      await run("UPDATE person_contact_links SET ended_at=datetime('now') WHERE person_id=?1 AND contact_point_id=?2", child, contact);
      expect(await suggested()).toBe(1);
      const household = nextId += 1;
      await run("INSERT INTO households (id,campus_id,name) VALUES (?1,1,'Family')", household);
      await run('INSERT INTO household_contact_links (campus_id,household_id,contact_point_id,source) VALUES (1,?1,?2,?3)', household, contact, 'test');
      expect(await suggested()).toBe(0);
    });

    it('suggests nobody for an address that is only written in another person’s record', async () => {
      const mapped = await mapCourse(await connection(), course(1).id);
      const address = 'written-elsewhere@example.test';
      await ownEmail(await person('Owner', 1, 'owner-main@example.test'), address, 'email_link');
      const suggested = async () => (await suggestLearningPeople(db, db, { connectionId: mapped.connectionId, emails: [address] })).size;
      expect(await suggested()).toBe(1);
      // For example a visitor made from a newcomer card: the record has the address, but no contact link.
      await person('Visitor', 1, address);
      expect(await suggested()).toBe(0);
    });

    it('suggests nobody when the household or visitor who shares the address is in another campus', async () => {
      const mapped = await mapCourse(await connection(), course(1).id);
      const here = scopeDatabase(db, 1);
      const suggested = async (address: string) => (
        await suggestLearningPeople(here, db, { connectionId: mapped.connectionId, emails: [address] })
      ).size;
      const family = 'north-family@example.test';
      await ownEmail(await person('Here One', 1, 'here-one@example.test'), family, 'email_link');
      expect(await suggested(family)).toBe(1);
      const household = nextId += 1;
      await run("INSERT INTO households (id,campus_id,name) VALUES (?1,?2,'North Family')", household, NORTH);
      await run(`INSERT INTO household_contact_links (campus_id,household_id,contact_point_id,source)
        SELECT ?1,?2,id,'test' FROM contact_points WHERE kind='email' AND normalized_value=?3`, NORTH, household, family);
      expect(await suggested(family)).toBe(0);
      const visitor = 'north-visitor@example.test';
      await ownEmail(await person('Here Two', 1, 'here-two@example.test'), visitor, 'email_link');
      expect(await suggested(visitor)).toBe(1);
      await person('North Visitor', NORTH, visitor);
      expect(await suggested(visitor)).toBe(0);
      // A visit card counts as well, until it is known to be the card of the same person.
      const carded = 'north-card@example.test';
      const owner = await person('Here Three', 1, 'here-three@example.test');
      await ownEmail(owner, carded, 'email_link');
      const card = `00000000-0000-4000-8000-${String(nextId += 1).padStart(12, '0')}`;
      await run(`INSERT INTO newcomer_submissions (id,name,email,locale,visit_date,source,campus_id)
        VALUES (?1,'North Card',?2,'en','2026-07-05','staff',?3)`, card, carded, NORTH);
      expect(await suggested(carded)).toBe(0);
      await run('UPDATE newcomer_submissions SET linked_person_id=?1 WHERE id=?2', owner, card);
      expect(await suggested(carded)).toBe(1);
    });

    it('keeps a confirmed link when the provider email changes, even to another member’s address', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Stable Learner');
      const other = await person('Other Owner', 1, 'other-owner@example.test');
      await ownEmail(other, 'other-owner@example.test', 'email_link');
      await link(mapped, `${target.id}-s1`, learner);
      await sync(mapped);
      target.students[0].email = 'other-owner@example.test';
      target.students[0].name = 'Other Owner';
      await sync(mapped);
      expect(await sees(learner)).toHaveLength(2);
      expect(await sees(other)).toEqual([]);
    });
  });

  describe('after a link changes', () => {
    it('unlinks completely: no access, no stored progress, and a re-sync brings nothing back', async () => {
      const target = course(2);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Leaving Learner');
      const classmate = await person('Classmate');
      turnIn(target, 1);
      turnIn(target, 2);
      const created = await link(mapped, `${target.id}-s1`, learner);
      await link(mapped, `${target.id}-s2`, classmate);
      await sync(mapped);
      expect(await sees(learner)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
      expect(await count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE person_id=?1', learner)).toBeGreaterThan(0);
      const classmateEvents = await count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE person_id=?1', classmate);

      expect(await unlink(mapped, created)).toEqual({ externalUserId: `${target.id}-s1`, personId: learner });
      expect(await unlink(mapped, created)).toBeNull();
      for (const round of ['before', 'after']) {
        if (round === 'after') await sync(mapped);
        expect(await sees(learner)).toEqual([]);
        expect(await count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE person_id=?1', learner)).toBe(0);
        expect(await count('SELECT COUNT(*) AS n FROM learning_identity_links WHERE person_id=?1', learner)).toBe(0);
        expect(await sees(classmate)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
        expect(await count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE person_id=?1', classmate)).toBe(classmateEvents);
      }
      expect((await rows(`SELECT event_type FROM identity_audit_events WHERE subject_person_id=?1 ORDER BY id`, learner))
        .map((row) => row.event_type)).toEqual(['learning_identity_linked', 'learning_identity_unlinked']);
    });

    it('repairs a wrong link: the wrong person loses the records and the right person gets them', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const wrong = await person('Wrong Person');
      const right = await person('Right Person');
      turnIn(target, 1);
      const created = await link(mapped, `${target.id}-s1`, wrong);
      await sync(mapped);
      await unlink(mapped, created);
      await link(mapped, `${target.id}-s1`, right);
      expect(await sees(right)).toEqual([]);
      await sync(mapped);
      expect(await sees(right)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
      expect(await sees(wrong)).toEqual([]);
    });

    it('does not let a synchronization that was already running restore a removed or replaced link', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const wrong = await person('Mid-sync Wrong');
      const right = await person('Mid-sync Right');
      turnIn(target, 1);
      const created = await link(mapped, `${target.id}-s1`, wrong);
      let changed = false;
      await expect(sync(mapped, async (input, init) => {
        const response = await classroom.fetch(input, init);
        if (!changed && String(input).includes('studentSubmissions')) {
          changed = true;
          await unlink(mapped, created);
          await link(mapped, `${target.id}-s1`, right);
        }
        return response;
      })).rejects.toBeDefined();
      expect(changed).toBe(true);
      expect(await sees(wrong)).toEqual([]);
      expect(await sees(right)).toEqual([]);
      await sync(mapped);
      expect(await sees(wrong)).toEqual([]);
      expect(await sees(right)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
    });

    it.each([
      ['deleted', "UPDATE people SET deleted_at='2026-08-01 00:00:00' WHERE id=?1"],
      ['deactivated', 'UPDATE people SET active=0 WHERE id=?1'],
      ['merged', `UPDATE people SET identity_state='merged',merged_into_person_id=${STAFF} WHERE id=?1`],
      ['moved away from the campus', 'UPDATE campus_memberships SET active=0 WHERE person_id=?1'],
    ])('stops access for a person who was %s, before and after a re-sync', async (_label, change) => {
      const target = course(2);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Changed Person');
      const classmate = await person('Unchanged Person');
      turnIn(target, 1);
      await link(mapped, `${target.id}-s1`, learner);
      await link(mapped, `${target.id}-s2`, classmate);
      await sync(mapped);
      expect(await sees(learner)).toHaveLength(2);
      await run(change, learner);
      expect(await sees(learner)).toEqual([]);
      // Nobody inherits the records, and the rest of the class keeps synchronizing.
      expect(await sees(STAFF)).toEqual([]);
      turnIn(target, 2);
      await expect(sync(mapped)).resolves.toMatchObject({ status: 'succeeded' });
      expect(await sees(learner)).toEqual([]);
      expect(await sees(STAFF)).toEqual([]);
      expect(await sees(classmate)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
      const shown = (await listLearningStaffLinks(scopeDatabase(db, 1), mapped)).find((row) => row.personId === learner);
      expect(shown?.usable).toBe(false);
    });

    it('takes a student who left the class out of the member view on the next sync', async () => {
      const target = course(2);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Dropped Student');
      await link(mapped, `${target.id}-s1`, learner);
      await sync(mapped);
      const shownAsSynced = async () => (await listLearningStaffLinks(scopeDatabase(db, 1), mapped))[0].synced;
      expect(await shownAsSynced()).toBe(true);
      target.students.shift();
      await sync(mapped);
      expect(await sees(learner)).toEqual([]);
      expect(await shownAsSynced()).toBe(false);
    });
  });

  /** The way the button, the schedule and a notification all run, with what happens to the connection. */
  async function orchestrate(
    target: { readonly connectionId: number; readonly externalCourseId: string },
    provider: 'google_classroom' | 'canvas', answer: typeof fetch, origin = 'https://canvas.example',
  ): Promise<void> {
    vi.stubGlobal('fetch', answer);
    try {
      await reconcileLearningProviderCourse({
        LEARNING_CREDENTIAL_KEYS: KEY_SECRET, GOOGLE_CLASSROOM_CLIENT_ID: CLIENT.clientId,
        GOOGLE_CLASSROOM_CLIENT_SECRET: CLIENT.clientSecret, CANVAS_OAUTH_CLIENT_ID: 'canvas-client',
        CANVAS_OAUTH_CLIENT_SECRET: 'made-up-secret', CANVAS_ALLOWED_ORIGINS: JSON.stringify([origin]),
      } as LearningSynchronizationEnv, db, {
        connectionId: target.connectionId, provider, externalCourseId: target.externalCourseId,
        trigger: 'notification', maxProviderPages: PAGES / 2,
      });
    } finally { vi.unstubAllGlobals(); }
  }
  const connectionRow = async (id: number) => (await rows(
    'SELECT status,last_error_code,revision,operation_marker FROM learning_provider_connections WHERE id=?1', id,
  ))[0];
  const programOf = async (courseId: number) => Number(
    (await rows('SELECT program_id FROM learning_courses WHERE id=?1', courseId))[0].program_id,
  );
  /** What staff are told about one class on the Learning page. */
  const leftOut = async (courseId: number) => {
    let shown: Awaited<ReturnType<typeof listLearningAdminSyncCourses>>[number] | undefined;
    for (let offset = 0, listed = 100; shown === undefined && listed === 100; offset += 100) {
      const page = await listLearningAdminSyncCourses(db, 100, offset);
      listed = page.length;
      shown = page.find((row) => row.courseId === courseId);
    }
    return shown && {
      skipped: shown.skippedCount, withheld: shown.withheldCount,
      ...(shown.unknownAudienceCount === 0 ? {} : { unknownAudience: shown.unknownAudienceCount }),
      ...(shown.postponedCount === 0 ? {} : { postponed: shown.postponedCount }),
    };
  };
  const everythingStored = async (courseId: number) => ({
    activities: await rows(`SELECT external_activity_id AS id,title,lifecycle_state AS state FROM learning_activities
      WHERE course_id=?1 ORDER BY external_activity_id`, courseId),
    resources: await rows(`SELECT r.external_resource_id AS id FROM learning_resources r
      JOIN learning_activities a ON a.id=r.activity_id WHERE a.course_id=?1 ORDER BY r.external_resource_id`, courseId),
    submissions: await rows(`SELECT activity_id,enrollment_id,status,submitted_at,returned_at FROM learning_submission_snapshots
      WHERE course_id=?1 ORDER BY activity_id,enrollment_id`, courseId),
    enrollments: await rows('SELECT external_enrollment_id AS id,state FROM learning_enrollments WHERE course_id=?1 ORDER BY 1', courseId),
  });

  describe('what Google Classroom really answers', () => {
    it('stores work the teacher returned although it was never handed in online', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      const learner = await person('Paper Work');
      await link(mapped, `${target.id}-s1`, learner);
      target.submissions.set(`w1/${target.id}-s1`, { state: 'RETURNED', at: '2026-08-17T12:00:00.000Z', onPaper: true });
      await sync(mapped);
      expect(await sees(learner)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:returned']);
      expect((await everythingStored(mapped.courseId)).submissions).toMatchObject([{ submitted_at: null, status: 'returned' }]);
      expect(await leftOut(mapped.courseId)).toEqual({ skipped: 0, withheld: 0 });
    });

    it('never stores work given to some students only, and removes what was stored before', async () => {
      const target = course(2, 2);
      target.materials.set('m1', 'Extra reading');
      const mapped = await mapCourse(await connection(), target.id);
      const learners = [await person('Whole Class'), await person('Extra Work')];
      for (const [index, learner] of learners.entries()) await link(mapped, `${target.id}-s${index + 1}`, learner);
      turnIn(target, 2, 2);
      await sync(mapped);
      expect(await sees(learners[0])).toContain('Assignment 2:not_submitted');
      target.individually.set('w2', [`${target.id}-s2`]);
      target.individually.set('m1', [`${target.id}-s2`]);
      await sync(mapped);
      for (const learner of learners) {
        expect(await sees(learner)).toEqual([`course:${mapped.courseId}`, 'Assignment 1:not_submitted']);
      }
      const stored = await everythingStored(mapped.courseId);
      expect(stored.activities.filter((row) => row.state !== 'deleted').map((row) => row.id)).toEqual(['coursework:w1']);
      expect(stored.resources).toEqual([]);
      expect(stored.submissions).toHaveLength(2);
      expect(await leftOut(mapped.courseId)).toEqual({ skipped: 0, withheld: 2 });
      // An audience Google adds later, or no answer about it, is treated the same way.
      for (const assigneeMode of ['SOMETHING_NEW', undefined]) {
        target.individually.clear();
        target.alter = (list, row) => (list === 'courseWork' ? { ...row, assigneeMode } : row);
        await sync(mapped);
        expect((await sees(learners[1])).filter((item) => item.startsWith('Assignment'))).toEqual([]);
      }
    });

    /** Two linked learners with three assignments and a material, synchronized once. */
    async function threeAssignments() {
      const target = course(3, 3);
      target.materials.set('m1', 'Reading');
      const mapped = await mapCourse(await connection(), target.id);
      const learners = [await person('Skip One'), await person('Skip Two')];
      for (const [index, learner] of learners.entries()) await link(mapped, `${target.id}-s${index + 1}`, learner);
      turnIn(target, 1, 1);
      turnIn(target, 1, 2);
      turnIn(target, 2, 2);
      await sync(mapped);
      return { target, mapped, learners };
    }

    it('counts work whose audience is not stated apart from work that is not for everyone', async () => {
      const { target, mapped, learners } = await threeAssignments();
      target.individually.set('w1', [`${target.id}-s1`]);
      target.alter = (list, row) => (list === 'courseWork' && row.id !== 'w1' ? { ...row, assigneeMode: undefined } : row);
      await sync(mapped);
      expect(await leftOut(mapped.courseId)).toEqual({ skipped: 0, withheld: 1, unknownAudience: 2 });
      expect(await sees(learners[0])).toEqual([`course:${mapped.courseId}`, 'Reading:none']);
    });

    it('stops at a page that lacks its list but has other fields, and takes an empty answer as an empty list', async () => {
      const { mapped } = await threeAssignments();
      const before = await everythingStored(mapped.courseId);
      const answering = (ending: string, body: unknown) => async (input: RequestInfo | URL, init?: RequestInit) => (
        new URL(String(input)).pathname.endsWith(ending)
          ? new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }) : classroom.fetch(input, init));
      for (const ending of ['/teachers', '/students', '/courseWorkMaterials', '/courseWork', '/studentSubmissions']) {
        for (const body of [{ items: [] }, { records: [{ id: 'w1' }], nextPageToken: '' }]) {
          await expect(sync(mapped, answering(ending, body)), ending).rejects.toMatchObject({ code: 'malformed_response' });
          expect(await everythingStored(mapped.courseId), ending).toEqual(before);
        }
      }
      for (const [ending, body] of [['/teachers', {}], ['/courseWorkMaterials', { nextPageToken: '' }], ['/courseWork', {}]] as const) {
        await expect(sync(mapped, answering(ending, body)), ending).resolves.toMatchObject({ status: 'succeeded' });
      }
      const work = (await everythingStored(mapped.courseId)).activities.filter((row) => String(row.id).startsWith('coursework:'));
      expect(work.map((row) => row.state)).toEqual(['deleted', 'deleted', 'deleted']);
    });

    it('stops at a submission of a student who was not asked for, and keeps the last result', async () => {
      const { target, mapped } = await threeAssignments();
      const before = await everythingStored(mapped.courseId);
      for (const stranger of [`${target.id}-s2`, `${target.id}-s3`, 'nobody']) {
        target.alter = (list, row) => (list === 'studentSubmissions' && row.courseWorkId === 'w2' && row.userId === `${target.id}-s1`
          ? { ...row, userId: stranger } : row);
        await expect(sync(mapped), stranger).rejects.toMatchObject({ code: 'malformed_response' });
        expect(await everythingStored(mapped.courseId), stranger).toEqual(before);
      }
    });

    it('skips and counts single unreadable rows, and keeps what was stored for them', async () => {
      const { target, mapped, learners } = await threeAssignments();
      const before = await everythingStored(mapped.courseId);
      const seen = await Promise.all(learners.map((learner) => sees(learner)));
      const breaks: Record<string, FakeCourse['alter']> = {
        'an unknown kind of work': (list, row) => (list === 'courseWork' && row.id === 'w1' ? { ...row, workType: 'PUZZLE' } : row),
        'a submission in an unknown state': (list, row) => (list === 'studentSubmissions' && row.courseWorkId === 'w2'
          && row.userId === `${target.id}-s1` ? { ...row, state: 'LOST' } : row),
        'an attachment without an address': (list, row) => (list === 'courseWorkMaterials'
          ? { ...row, materials: [{ link: { title: 'No address' } }, (row.materials as unknown[])[1]] } : row),
        'an enrollment without its class': (list, row) => (list === 'students' && row.userId === `${target.id}-s2`
          ? { ...row, courseId: undefined } : row),
        'work without its own id': (list, row) => (list === 'courseWork' && row.id === 'w3' ? { ...row, id: undefined, assigneeMode: 'ALL_STUDENTS' } : row),
      };
      for (const [name, alter] of Object.entries(breaks)) {
        target.alter = alter;
        await expect(sync(mapped), name).resolves.toMatchObject({ status: 'succeeded', removedCount: 0 });
        expect(await leftOut(mapped.courseId), name).toEqual({ skipped: 1, withheld: 0 });
        expect(await everythingStored(mapped.courseId), name).toEqual(before);
        expect(await Promise.all(learners.map((learner) => sees(learner))), name).toEqual(seen);
      }
    });

    it('protects only what cannot be read, never work that is gone or not for the whole class', async () => {
      const { target, mapped, learners } = await threeAssignments();
      target.alter = (list, row) => (list === 'courseWork' && row.id === 'w1' ? { ...row, workType: 'PUZZLE' } : row);
      target.work.delete('w3');
      await sync(mapped);
      expect(await sees(learners[0])).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted', 'Assignment 2:submitted', 'Reading:none']);
      // An unreadable row never protects an item that is no longer for the whole class.
      target.individually.set('w2', [`${target.id}-s1`]);
      target.alter = (list, row) => (list === 'courseWork' && row.id === 'w1' ? { ...row, id: undefined } : row);
      await sync(mapped);
      expect(await sees(learners[1])).toEqual([`course:${mapped.courseId}`, 'Assignment 1:not_submitted', 'Reading:none']);
      expect(await count(`SELECT COUNT(*) AS n FROM learning_submission_snapshots s JOIN learning_activities a ON a.id=s.activity_id
        WHERE a.course_id=?1 AND a.external_activity_id='coursework:w2'`, mapped.courseId)).toBe(0);
      // When the item that is not for everyone cannot be named, any stored one could be it, so none stays.
      target.individually.clear();
      target.alter = (list, row) => (list !== 'courseWork' ? row
        : row.id === 'w1' ? { ...row, id: undefined } : { ...row, id: undefined, assigneeMode: undefined });
      await sync(mapped);
      expect(await sees(learners[1])).toEqual([`course:${mapped.courseId}`, 'Reading:none']);
    });

    it('is not stopped by an unreadable row about a classmate nobody linked, and does not count it', async () => {
      const target = course(42, 10);
      const mapped = await mapCourse(await connection(), target.id);
      for (let index = 1; index <= 41; index += 1) await link(mapped, `${target.id}-s${index}`, await person('Most'));
      target.alter = (list, row) => (row.userId === `${target.id}-s42`
        ? { ...row, ...(list === 'students' ? { courseId: undefined } : { state: 'LOST' }) } : row);
      classroom.submissionReads.length = 0;
      await expect(sync(mapped)).resolves.toMatchObject({ status: 'succeeded' });
      expect(classroom.submissionReads).toContain(null);
      expect(await leftOut(mapped.courseId)).toEqual({ skipped: 0, withheld: 0 });
    });

    it('reads long names, missing optional fields and smaller pages than it asked for', async () => {
      const target = course(120, 70);
      target.name = '圣'.repeat(700);
      target.work.set('w1', 'T'.repeat(3_000));
      target.alter = (list, row) => (list === 'courseWork' && row.id === 'w2'
        ? { ...row, creationTime: undefined, updateTime: undefined, dueDate: { year: 2026, month: 9, day: 1 } } : row);
      classroom.pageLimit = 30;
      try {
        const mapped = await mapCourse(await connection(), target.id);
        const learner = await person('Small Pages');
        await link(mapped, `${target.id}-s120`, learner);
        await sync(mapped);
        const seen = await sees(learner);
        expect(seen).toHaveLength(71);
        expect(seen.some((title) => title.startsWith('TTT') && title.includes('…'))).toBe(true);
        expect(await leftOut(mapped.courseId)).toEqual({ skipped: 0, withheld: 0 });
        expect((await rows(`SELECT due_at FROM learning_activities WHERE course_id=?1 AND external_activity_id='coursework:w2'`, mapped.courseId))[0].due_at)
          .toBe('2026-09-01T23:59:00.000Z');
      } finally { classroom.pageLimit = 100; }
    });
  });

  describe('what Canvas really answers', () => {
    async function canvasClass(host: string, students: string[]) {
      const canvas = new FakeCanvas(`https://${host}.example`);
      const target = canvas.addCourse(`real-${nextId += 1}`, 'Real');
      target.students = students;
      const mapped = await canvasCourse(canvas, target.id);
      const learners: number[] = [];
      for (const externalUserId of students) {
        const personId = await person('Canvas Learner');
        learners.push(personId);
        await linkLearningIdentity(db, { connectionId: mapped.connectionId, provider: 'canvas', externalUserId, personId, actorPersonId: STAFF });
      }
      return { canvas, target, learners, ...mapped, run: () => syncCanvas(canvas, mapped.connectionId, target.id) };
    }

    it('copes with Student View, practice quizzes and work graded on paper', async () => {
      const real = await canvasClass('canvas-ordinary', ['71']);
      real.target.assignments = 1;
      real.target.studentView = true;
      real.target.gradedOnPaper.add('1/71');
      real.target.quizzes.push({ id: 5, assignmentId: 50, forEveryone: true }, { id: 6, assignmentId: null, forEveryone: true });
      await expect(real.run()).resolves.toMatchObject({ status: 'succeeded' });
      expect(await sees(real.learners[0])).toEqual([`course:${real.courseId}`, 'Assignment 1:returned', 'Quiz 5:not_submitted']);
      expect(await leftOut(real.courseId)).toEqual({ skipped: 0, withheld: 1 });
    });

    it('lists a graded survey once, like any other quiz', async () => {
      const real = await canvasClass('canvas-survey', ['73']);
      real.target.quizzes.push({ id: 7, assignmentId: 70, forEveryone: true, gradedSurvey: true });
      await expect(real.run()).resolves.toMatchObject({ status: 'succeeded' });
      expect(await sees(real.learners[0])).toEqual([`course:${real.courseId}`, 'Quiz 7:not_submitted']);
      expect(await leftOut(real.courseId)).toEqual({ skipped: 0, withheld: 0 });
    });

    it('never stores work given to some students only, and removes it and earlier module items', async () => {
      const real = await canvasClass('canvas-individual', ['81', '82']);
      real.target.assignments = 2;
      real.target.quizzes.push({ id: 5, assignmentId: 50, forEveryone: true });
      await real.run();
      await run(`INSERT INTO learning_activities (campus_id,course_id,external_activity_id,title,kind,lifecycle_state,launch_url)
        VALUES (1,?1,'module:7:item:8','Earlier page','material','published',?2)`, real.courseId, `${real.canvas.origin}/courses/${real.target.id}/modules/items/8`);
      expect(await sees(real.learners[0])).toEqual(expect.arrayContaining(['Assignment 2:not_submitted', 'Quiz 5:not_submitted', 'Earlier page:none']));
      real.target.individually.set(2, ['82']);
      real.target.quizzes[0] = { id: 5, assignmentId: 50, forEveryone: false };
      await real.run();
      for (const learner of real.learners) expect(await sees(learner)).toEqual([`course:${real.courseId}`, 'Assignment 1:not_submitted']);
      expect(await leftOut(real.courseId)).toEqual({ skipped: 0, withheld: 2 });
      expect(real.canvas.calls.some((path) => path.includes('/modules'))).toBe(false);
      real.target.alter = (list, row) => (list === 'assignments' ? { ...row, visible_to_everyone: undefined } : row);
      await real.run();
      expect(await sees(real.learners[0])).toEqual([`course:${real.courseId}`]);
      // An older Canvas says nothing about it, which staff are told separately.
      expect(await leftOut(real.courseId)).toEqual({ skipped: 0, withheld: 1, unknownAudience: 2 });
    });

    it('stops at an answer that is not a list, and keeps the last result', async () => {
      const real = await canvasClass('canvas-not-a-list', ['83']);
      real.target.assignments = 1;
      await real.run();
      const before = await everythingStored(real.courseId);
      const { fetch: answer } = real.canvas;
      for (const ending of ['/enrollments', '/assignments', '/quizzes', '/students/submissions']) {
        for (const body of ['{}', '{"items":[]}']) {
          const canvas = Object.assign(Object.create(real.canvas), {
            origin: real.canvas.origin,
            fetch: async (input: RequestInfo | URL) => (new URL(String(input)).pathname.endsWith(ending) ? new Response(body) : answer(input)),
          }) as FakeCanvas;
          await expect(syncCanvas(canvas, real.connectionId, real.target.id), ending).rejects.toMatchObject({ code: 'malformed_response' });
          expect(await everythingStored(real.courseId), ending).toEqual(before);
        }
      }
    });

    it('is not stopped by an unreadable row about a classmate nobody linked, and does not count it', async () => {
      const real = await canvasClass('canvas-classmate', ['84']);
      real.target.assignments = 1;
      real.target.students = ['84', '85'];
      real.target.alter = (list, row) => (list === 'enrollments' && row.user_id === '85' ? { ...row, type: 'GuestEnrollment' } : row);
      await expect(real.run()).resolves.toMatchObject({ status: 'succeeded' });
      expect(await leftOut(real.courseId)).toEqual({ skipped: 0, withheld: 0 });
    });

    it('leaves a person as stored when only one of their two rows can be read', async () => {
      const real = await canvasClass('canvas-two-rows', ['86', '87']);
      real.target.assignments = 1;
      real.target.returned.add('1/86');
      await real.run();
      const before = await everythingStored(real.courseId);
      // The second section says something else about the person: a readable row alone would end the enrollment.
      real.target.students = ['86', '86', '87'];
      let row86 = 0;
      real.target.alter = (list, row) => {
        if (list !== 'enrollments' || row.user_id !== '86') return row;
        row86 += 1;
        return row86 % 2 === 1 ? { ...row, enrollment_state: 'completed' } : { ...row, type: 'GuestEnrollment' };
      };
      await expect(real.run()).resolves.toMatchObject({ status: 'succeeded', removedCount: 0 });
      expect(await everythingStored(real.courseId)).toEqual(before);
      expect(await leftOut(real.courseId)).toEqual({ skipped: 1, withheld: 0 });
    });

    it('skips and counts single unreadable rows, and keeps what was stored for them', async () => {
      const real = await canvasClass('canvas-unreadable', ['91', '92']);
      real.target.assignments = 2;
      real.target.quizzes.push({ id: 5, assignmentId: 50, forEveryone: true }, { id: 6, assignmentId: null, forEveryone: true });
      real.target.returned.add('1/91');
      await real.run();
      const before = await everythingStored(real.courseId);
      const breaks: Record<string, typeof real.target.alter> = {
        'an assignment without a name': (list, row) => (list === 'assignments' && row.id === 1 ? { ...row, name: null } : row),
        'a submission in an unknown state': (list, row) => (list === 'submissions' && row.id === '1-91' ? { ...row, workflow_state: 'new_state' } : row),
        'an unknown kind of enrollment': (list, row) => (list === 'enrollments' && row.user_id === '92' ? { ...row, type: 'GuestEnrollment' } : row),
        'a quiz with an unreadable assignment': (list, row) => (list === 'quizzes' && row.id === 5 ? { ...row, assignment_id: {} } : row),
        'an assignment without its own id': (list, row) => (list === 'assignments' && row.id === 2 ? { ...row, id: null } : row),
      };
      for (const [name, alter] of Object.entries(breaks)) {
        real.target.alter = alter;
        await expect(real.run(), name).resolves.toMatchObject({ status: 'succeeded', removedCount: 0 });
        expect(await leftOut(real.courseId), name).toEqual({ skipped: 1, withheld: 1 });
        expect(await everythingStored(real.courseId), name).toEqual(before);
      }
    });

    it('unmaps a class that was synchronized, and maps it again with its history', async () => {
      const canvas = new FakeCanvas('https://canvas-unmap.example');
      const target = canvas.addCourse(`unmap-${nextId += 1}`, 'Unmap');
      target.assignments = 1;
      target.students = ['61', '62'];
      const { connectionId, courseId } = await canvasCourse(canvas, target.id);
      const leaver = await person('Leaves');
      const stays = await person('Stays');
      for (const [externalUserId, personId] of [['61', leaver], ['62', stays]] as const) {
        await linkLearningIdentity(db, { connectionId, provider: 'canvas', externalUserId, personId, actorPersonId: STAFF });
      }
      await syncCanvas(canvas, connectionId, target.id);
      expect(await sees(leaver)).toHaveLength(2);
      const environment = async () => ({
        connectionId, allowedOrigins: Object.freeze([canvas.origin]), clientId: 'canvas-client', clientSecret: 'made-up-secret',
        keyRing: await importLearningCredentialKeyRing(KEY_SECRET), fetcher: canvas.fetch,
        signal: new AbortController().signal, now: Date.now,
      });
      const change = async () => ({
        ...await environment(), externalCourseId: target.id, actorPersonId: STAFF,
        expectedRevision: Number((await connectionRow(connectionId)).revision),
      });
      await unmapSelectedCanvasCourse(db, await change());
      expect(await sees(leaver)).toEqual([]);
      expect((await listLearningAdminSyncCourses(db, 100)).some((row) => row.courseId === courseId)).toBe(false);
      expect(await count('SELECT COUNT(*) AS n FROM learning_sync_runs WHERE course_id=?1', courseId)).toBe(1);
      target.students = ['62'];

      // A program that may not be used changes nothing: not the connection, and not its settings.
      const archived = await createLearningStaffProgram(scopeDatabase(db, 1), { displayName: 'Archived', actorPersonId: STAFF });
      await setLearningProgramStatus(db, { programId: archived.programId, status: 'archived', actorPersonId: STAFF });
      const untouched = await connectionRow(connectionId);
      await expect(mapSelectedCanvasCourse(db, { ...await change(), programId: archived.programId })).rejects.toBeDefined();
      expect(await connectionRow(connectionId)).toEqual(untouched);
      expect(await count('SELECT COUNT(*) AS n FROM learning_canvas_webhook_configs WHERE connection_id=?1', connectionId)).toBe(0);

      const program = await createLearningStaffProgram(scopeDatabase(db, 1), { displayName: 'Again', actorPersonId: STAFF });
      await expect(mapSelectedCanvasCourse(db, { ...await change(), programId: program.programId }))
        .resolves.toMatchObject({ courseId, programId: program.programId });
      // Who belongs to the class is decided by the next synchronization, not by what was stored earlier.
      expect(await sees(leaver)).toEqual([]);
      expect(await sees(stays)).toEqual([]);
      await syncCanvas(canvas, connectionId, target.id);
      expect(await sees(leaver)).toEqual([]);
      expect(await sees(stays)).toEqual([`course:${courseId}`, 'Assignment 1:not_submitted']);
      expect((await connectionRow(connectionId)).status).toBe('active');
      // A class the account can no longer see stays on the list, so that it can still be unmapped.
      canvas.courses.delete(target.id);
      const other = await createLearningStaffProgram(scopeDatabase(db, NORTH), { displayName: 'Canvas North', actorPersonId: STAFF });
      const { lostCourses, programs } = await listCanvasCourseOptions(db, await environment());
      expect(lostCourses).toEqual([{ externalCourseId: target.id, displayName: 'Unmap' }]);
      // Only programs of the connection's campus are offered.
      expect(programs.map((row) => row.programId)).toContain(program.programId);
      expect(programs.map((row) => row.programId)).not.toContain(other.programId);
    });

    it('leaves a class of an archived program alone, whatever notification arrives', async () => {
      const real = await canvasClass('canvas-archived', ['96']);
      real.target.assignments = 1;
      await real.run();
      const before = [await everythingStored(real.courseId), await connectionRow(real.connectionId)];
      await setLearningProgramStatus(db, { programId: await programOf(real.courseId), status: 'archived', actorPersonId: STAFF });
      real.target.assignments = 0;
      real.canvas.calls.length = 0;
      await expect(orchestrate(
        { connectionId: real.connectionId, externalCourseId: real.target.id }, 'canvas', real.canvas.fetch, real.canvas.origin,
      )).rejects.toBeInstanceOf(LearningSyncPausedError);
      expect(real.canvas.calls).toEqual([]);
      expect([await everythingStored(real.courseId), await connectionRow(real.connectionId)]).toEqual(before);
    });

    it('keeps the connection when Canvas refuses one class, and not when it refuses the sign-in', async () => {
      const real = await canvasClass('canvas-refused', ['95']);
      real.canvas.refusedCourses.add(real.target.id);
      const target = { connectionId: real.connectionId, externalCourseId: real.target.id };
      await expect(orchestrate(target, 'canvas', real.canvas.fetch, real.canvas.origin)).rejects.toMatchObject({ code: 'permission_denied' });
      expect(await connectionRow(real.connectionId)).toMatchObject({ status: 'active' });
      real.canvas.tokenRefused = true;
      await expect(orchestrate(target, 'canvas', real.canvas.fetch, real.canvas.origin)).rejects.toMatchObject({ code: 'authentication_required' });
      expect(await connectionRow(real.connectionId)).toMatchObject({ status: 'error' });
    });
  });

  it('names a refused class and keeps the other classes of its connection', async () => {
    const campus = nextId += 1;
    await run('INSERT INTO campuses (id,slug,name) VALUES (?1,?2,?2)', campus, `refused-${campus}`);
    const connectionId = await connection(campus);
    const kept = course(1);
    const refused = course(1);
    refused.name = 'Refused Class';
    const mappedKept = await mapCourse(connectionId, kept.id, campus);
    const mappedRefused = await mapCourse(connectionId, refused.id, campus);
    const learner = await person('Two Classes', campus);
    await link(mappedKept, `${kept.id}-s1`, learner);
    await sync(mappedKept);
    classroom.refusedCourses.add(refused.id);
    await expect(orchestrate(mappedRefused, 'google_classroom', classroom.fetch)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await connectionRow(connectionId)).toMatchObject({ status: 'active' });
    expect(await sees(learner, campus)).toHaveLength(2);
    expect((await getLearningSetupState(scopeDatabase(db, campus))).lastSyncError).toEqual({ code: 'permission_denied', courseName: 'Refused Class' });
    await expect(orchestrate(mappedKept, 'google_classroom', classroom.fetch)).resolves.toBeUndefined();
  });

  describe('an archived program', () => {
    it('is not changed by a notification, and neither is its connection', async () => {
      const target = course(1, 2);
      turnIn(target, 1);
      const mapped = await mapCourse(await connection(), target.id);
      await link(mapped, `${target.id}-s1`, await person('Archived Learner'));
      await sync(mapped);
      const program = { programId: await programOf(mapped.courseId), actorPersonId: STAFF };
      const before = [await everythingStored(mapped.courseId), await connectionRow(mapped.connectionId)];
      const runs = () => rows('SELECT status FROM learning_sync_runs WHERE course_id=?1 ORDER BY id', mapped.courseId);
      target.work.clear();
      await setLearningProgramStatus(db, { ...program, status: 'archived' });
      classroom.calls.length = 0;
      classroom.outage = 403;
      try {
        await expect(orchestrate(mapped, 'google_classroom', classroom.fetch)).rejects.toBeInstanceOf(LearningSyncPausedError);
      } finally { classroom.outage = null; }
      expect(classroom.calls).toEqual([]);
      expect(await runs()).toEqual([{ status: 'succeeded' }]);
      expect([await everythingStored(mapped.courseId), await connectionRow(mapped.connectionId)]).toEqual(before);

      // Archived while the class was being read: nothing of that reading is stored.
      await setLearningProgramStatus(db, { ...program, status: 'active' });
      await expect(orchestrate(mapped, 'google_classroom', async (input, init) => {
        const answer = await classroom.fetch(input, init);
        if (String(input).includes('/courseWork?')) await setLearningProgramStatus(db, { ...program, status: 'archived' });
        return answer;
      })).rejects.toBeInstanceOf(LearningSyncPausedError);
      expect(await runs()).toEqual([{ status: 'succeeded' }, { status: 'cancelled' }]);
      expect([await everythingStored(mapped.courseId), await connectionRow(mapped.connectionId)]).toEqual(before);
      await setLearningProgramStatus(db, { ...program, status: 'active' });
      await orchestrate(mapped, 'google_classroom', classroom.fetch);
      expect((await everythingStored(mapped.courseId)).activities.every((row) => row.state === 'deleted')).toBe(true);
    });

    it('does not have its Google notifications renewed until it is restored', async () => {
      const target = course(1);
      const mapped = await mapCourse(await connection(), target.id);
      await run(`INSERT INTO learning_google_registrations
        (campus_id,connection_id,external_course_id,feed_type,registration_id,topic_name,expiry_time)
        VALUES (1,?1,?2,'COURSE_ROSTER_CHANGES',?3,'projects/made-up/topics/classroom','2026-08-18T12:00:00.000Z')`,
      mapped.connectionId, target.id, `registration-${mapped.connectionId}`);
      const due = async () => (await listGoogleClassroomRegistrationsDue(db, {
        now: '2026-08-17T12:00:00.000Z', renewalHorizon: '2026-08-19T12:00:00.000Z',
        topicName: 'projects/made-up/topics/classroom', limit: 100,
      })).filter((row) => row.connectionId === mapped.connectionId).length;
      const program = { programId: await programOf(mapped.courseId), actorPersonId: STAFF };
      expect(await due()).toBe(1);
      await setLearningProgramStatus(db, { ...program, status: 'archived' });
      expect(await due()).toBe(0);
      await setLearningProgramStatus(db, { ...program, status: 'active' });
      expect(await due()).toBe(1);
      await run('DELETE FROM learning_google_registrations WHERE connection_id=?1', mapped.connectionId);
    });
  });

  it('shows nothing of a class that was unmapped and mapped again until it is synchronized', async () => {
    const target = course(2);
    const mapped = await mapCourse(await connection(), target.id);
    const leaver = await person('Left Meanwhile');
    const stays = await person('Still There');
    await link(mapped, `${target.id}-s1`, leaver);
    await link(mapped, `${target.id}-s2`, stays);
    await sync(mapped);
    const environment = async () => ({
      connectionId: mapped.connectionId, ...CLIENT, keyRing: await importLearningCredentialKeyRing(KEY_SECRET),
      fetcher: classroom.fetch, nowEpochMs: Date.now(),
    });
    const unmap = async () => unmapSelectedGoogleClassroomCourse(db, {
      ...await environment(), externalCourseId: target.id, actorPersonId: STAFF,
      expectedRevision: Number((await connectionRow(mapped.connectionId)).revision),
    });
    const inactive = () => count("SELECT COUNT(*) AS n FROM learning_enrollments WHERE course_id=?1 AND state='inactive'", mapped.courseId);
    // Unmapping needs no active program.
    await setLearningProgramStatus(db, { programId: await programOf(mapped.courseId), status: 'archived', actorPersonId: STAFF });
    await unmap();
    expect(await inactive()).toBe(2);
    // A class unmapped by an earlier version still has its enrollments; mapping it again ends them too.
    await run("UPDATE learning_enrollments SET state='active' WHERE course_id=?1", mapped.courseId);
    target.students.shift();
    expect((await mapCourse(mapped.connectionId, target.id)).courseId).toBe(mapped.courseId);
    expect(await sees(leaver)).toEqual([]);
    expect(await sees(stays)).toEqual([]);
    await sync(mapped);
    expect(await sees(leaver)).toEqual([]);
    expect(await sees(stays)).toHaveLength(2);
    // Choosing another program for a class that is still mapped takes nothing away.
    await mapCourse(mapped.connectionId, target.id);
    expect(await sees(stays)).toHaveLength(2);
    classroom.courses.delete(target.id);
    expect((await listGoogleClassroomCourseOptions(db, await environment())).lostCourses)
      .toEqual([{ externalCourseId: target.id, displayName: 'Genesis' }]);
  });

  it('offers and accepts only programs of the connection’s own campus, also without a campus choice', async () => {
    const target = course(1);
    const connectionId = await connection(NORTH);
    const own = await createLearningStaffProgram(scopeDatabase(db, NORTH), { displayName: 'North Program', actorPersonId: STAFF });
    const other = await createLearningStaffProgram(scopeDatabase(db, 1), { displayName: 'Main Program', actorPersonId: STAFF });
    const { programs } = await listGoogleClassroomCourseOptions(db, {
      connectionId, ...CLIENT, keyRing: await importLearningCredentialKeyRing(KEY_SECRET), fetcher: classroom.fetch, nowEpochMs: Date.now(),
    });
    expect(programs.map((row) => row.programId)).toContain(own.programId);
    expect(programs.map((row) => row.programId)).not.toContain(other.programId);
    const map = (programId: number) => mapLearningCourse(db, {
      programId,
      course: {
        connectionId, provider: 'google_classroom', externalCourseId: target.id, displayName: 'Class',
        launchUrl: `https://classroom.google.com/c/${target.id}`, lifecycleState: 'active', providerUpdatedAt: null, lastSyncedAt: null,
      },
      urlPolicy: { connectionId, provider: 'google_classroom', baseUrl: null, ...GOOGLE_RESOURCE_ORIGINS },
    });
    await expect(map(other.programId)).rejects.toBeInstanceOf(LearningPersistenceError);
    await expect(map(own.programId)).resolves.toMatchObject({ programId: own.programId });
  });

  it('lets the events of a link be deleted only while that link is being removed', async () => {
    const target = course(1);
    const mapped = await mapCourse(await connection(), target.id);
    turnIn(target, 1);
    const { identityLinkId } = await link(mapped, `${target.id}-s1`, await person('Guarded'));
    await sync(mapped);
    const events = () => count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE identity_link_id=?1', identityLinkId);
    const stored = await events();
    expect(stored).toBeGreaterThan(0);
    for (const status of ['active', 'conflict']) {
      await run('UPDATE learning_identity_links SET status=?2 WHERE id=?1', identityLinkId, status);
      await expect(run('DELETE FROM learning_activity_events WHERE identity_link_id=?1', identityLinkId), status)
        .rejects.toThrow(/append_only/u);
      expect(await events(), status).toBe(stored);
    }
    await run("UPDATE learning_identity_links SET status='disabled' WHERE id=?1", identityLinkId);
    await run('DELETE FROM learning_activity_events WHERE identity_link_id=?1', identityLinkId);
    expect(await events()).toBe(0);
  });

  it('unlinks only the account and person that staff saw, even when the id was used again', async () => {
    const target = course(2);
    const mapped = await mapCourse(await connection(), target.id);
    const [anna, ben] = [await person('Anna'), await person('Ben')];
    turnIn(target, 2);
    const shown = await link(mapped, `${target.id}-s1`, anna);
    await unlink(mapped, shown);
    const current = await link(mapped, `${target.id}-s2`, ben);
    // SQLite gives the highest free id out again; PostgreSQL never does.
    if (current.identityLinkId !== shown.identityLinkId) expect(current.identityLinkId).toBeGreaterThan(shown.identityLinkId);
    await sync(mapped);
    const before = await sees(ben);
    expect(before).toHaveLength(2);
    for (const stale of [
      { ...shown, identityLinkId: current.identityLinkId },
      { ...current, personId: anna }, { ...current, externalUserId: `${target.id}-s1` },
    ]) expect(await unlink(mapped, stale)).toBeNull();
    expect(await sees(ben)).toEqual(before);
    expect(await count("SELECT COUNT(*) AS n FROM identity_audit_events WHERE event_type='learning_identity_unlinked' AND subject_person_id=?1", ben)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE person_id=?1', ben)).toBeGreaterThan(0);
  });

  it('does not let an old page unlink the same person and account after they were linked again', async () => {
    const target = course(1);
    const mapped = await mapCourse(await connection(), target.id);
    const anna = await person('Anna Again');
    turnIn(target, 1);
    const shown = await link(mapped, `${target.id}-s1`, anna);
    const oldVersion = await shownVersion(mapped, anna);
    await unlink(mapped, shown);
    // Two rounds: an entry of an earlier unlink must not be taken for the current one either.
    for (const _round of [1, 2]) {
      const current = await link(mapped, `${target.id}-s1`, anna);
      await sync(mapped);
      const before = await sees(anna);
      expect(before).toEqual([`course:${mapped.courseId}`, 'Assignment 1:submitted']);
      const audit = () => count("SELECT COUNT(*) AS n FROM identity_audit_events WHERE event_type='learning_identity_unlinked' AND subject_person_id=?1", anna);
      const entries = await audit();
      // Everything else in the form is the same: on SQLite the new link can also have the old id.
      expect(await unlink(mapped, current, oldVersion)).toBeNull();
      expect(await sees(anna)).toEqual(before);
      expect(await count('SELECT COUNT(*) AS n FROM learning_activity_events WHERE person_id=?1', anna)).toBeGreaterThan(0);
      expect(await rows('SELECT status FROM learning_identity_links WHERE person_id=?1', anna)).toEqual([{ status: 'active' }]);
      expect(await audit()).toBe(entries);
      expect(await unlink(mapped, current)).not.toBeNull();
      expect(await audit()).toBe(entries + 1);
    }
    // An unlink on another connection says nothing about this one.
    const again = await link(mapped, `${target.id}-s1`, anna);
    const version = await shownVersion(mapped, anna);
    const other = course(1);
    const mappedOther = await mapCourse(await connection(), other.id);
    await unlink(mappedOther, await link(mappedOther, `${other.id}-s1`, anna));
    expect(await shownVersion(mapped, anna)).toBe(version);
    expect(await unlink(mapped, again, version)).not.toBeNull();
  });

  it('lists every class for a manual synchronization, also those after the first page', async () => {
    const campus = nextId += 1;
    await run('INSERT INTO campuses (id,slug,name) VALUES (?1,?2,?2)', campus, `pages-${campus}`);
    const connectionId = await connection(campus);
    const { courseId } = await mapCourse(connectionId, course(1).id, campus);
    for (let index = 1; index <= 54; index += 1) {
      await run(`INSERT INTO learning_courses (campus_id,connection_id,program_id,provider,external_course_id,display_name,launch_url,lifecycle_state)
        SELECT campus_id,connection_id,program_id,provider,?2,'Genesis',launch_url,'active' FROM learning_courses WHERE id=?1`,
      courseId, `copy-${campus}-${index}`);
    }
    const scoped = scopeDatabase(db, campus);
    const first = await listLearningAdminSyncCourses(scoped, 51, 0);
    const second = await listLearningAdminSyncCourses(scoped, 51, 50);
    expect(first).toHaveLength(51);
    expect(second).toHaveLength(5);
    expect(new Set([...first.slice(0, 50), ...second].map((row) => row.courseId)).size).toBe(55);
    expect(await listLearningAdminSyncCourses(scoped, 51, 100)).toEqual([]);
  });

  it('walks the setup checklist from nothing to finished', async () => {
    const north = NORTH + 1;
    await run("INSERT INTO campuses (id,slug,name) VALUES (?1,'setup-links','Setup')", north);
    const scoped = scopeDatabase(db, north);
    const state = () => getLearningSetupState(scoped);
    expect(await state()).toEqual({
      connections: 0, activeConnections: 0, firstActiveConnection: null, activePrograms: 0, mappedCourses: 0,
      firstCourseId: null, linkedPeople: 0, waitingForSync: 0, peopleWithCourses: 0, lastSyncError: null,
    });
    const target = course(1);
    const connectionId = await connection(north);
    const mapped = await mapCourse(connectionId, target.id, north);
    expect(await state()).toMatchObject({
      activeConnections: 1, firstActiveConnection: { connectionId, provider: 'google_classroom' },
      activePrograms: 1, mappedCourses: 1, firstCourseId: mapped.courseId, linkedPeople: 0,
    });
    await link(mapped, `${target.id}-s1`, await person('Setup Learner', north));
    expect(await state()).toMatchObject({ linkedPeople: 1, waitingForSync: 1, peopleWithCourses: 0 });
    classroom.outage = 403;
    await expect(sync(mapped)).rejects.toBeDefined();
    classroom.outage = null;
    expect(await state()).toMatchObject({ waitingForSync: 1, lastSyncError: { code: 'permission_denied', courseName: 'Genesis' } });
    await sync(mapped);
    expect(await state()).toMatchObject({ waitingForSync: 0, peopleWithCourses: 1, lastSyncError: null });
    // Somebody who may no longer have access is not somebody a synchronization would bring in.
    const waiting = await person('Setup Waiting', north);
    target.students.push({ id: `${target.id}-late`, name: 'Late', email: 'late@example.test' });
    await link(mapped, `${target.id}-late`, waiting);
    expect(await state()).toMatchObject({ waitingForSync: 1 });
    await run('UPDATE people SET active=0 WHERE id=?1', waiting);
    expect(await state()).toMatchObject({ waitingForSync: 0 });
  });

  it('keeps naming the course that is too large while another course synchronizes', async () => {
    const campus = NORTH + 2;
    await run("INSERT INTO campuses (id,slug,name) VALUES (?1,'size-links','Size')", campus);
    const connectionId = await connection(campus);
    const large = course(1, 1_900);
    const small = course(1);
    large.name = 'Year Course';
    const mappedLarge = await mapCourse(connectionId, large.id, campus);
    const mappedSmall = await mapCourse(connectionId, small.id, campus);
    const learner = await person('Year Learner', campus);
    turnIn(large, 1);
    await link(mappedLarge, `${large.id}-s1`, learner);
    await sync(mappedLarge);
    const before = await sees(learner, campus);
    expect(before.length).toBeGreaterThan(1);
    for (let index = 1; index <= 200; index += 1) large.work.set(`extra-${index}`, 'Too many');
    await expect(sync(mappedLarge)).rejects.toMatchObject({ code: 'pagination_limit' });
    await sync(mappedSmall);
    const error = async () => (await getLearningSetupState(scopeDatabase(db, campus))).lastSyncError;
    expect(await error()).toEqual({ code: 'pagination_limit', courseName: 'Year Course' });
    // The server clock may be corrected backwards between two runs. Ordered by time, the earlier
    // success would then count as the latest run and the message would disappear.
    await run(`UPDATE learning_sync_runs SET started_at='2020-01-01T00:00:00.000Z'
      WHERE course_id=?1 AND status='failed'`, mappedLarge.courseId);
    expect(await rows(`SELECT status FROM learning_sync_runs WHERE course_id=?1
      ORDER BY started_at DESC,id DESC LIMIT 1`, mappedLarge.courseId)).toEqual([{ status: 'succeeded' }]);
    expect(await error()).toEqual({ code: 'pagination_limit', courseName: 'Year Course' });
    // Members keep the last complete result, and the message goes away once the course fits again.
    expect(await sees(learner, campus)).toEqual(before);
    for (let index = 1; index <= 200; index += 1) large.work.delete(`extra-${index}`);
    await sync(mappedLarge);
    expect(await error()).toBeNull();
  });

  describe.each([
    { students: 230, linked: 10 },
    { students: 40, linked: 40 },
  ])('a school year of 60 assignments and 40 materials, $linked of $students linked', ({ students, linked }) => {
    const assignments = 60;
    const materials = 40;
    const stored = (courseId: number) => rows(`SELECT
      (SELECT COUNT(*) FROM learning_enrollments WHERE course_id=?1) AS people,
      (SELECT COUNT(*) FROM learning_activities WHERE course_id=?1 AND lifecycle_state<>'deleted') AS activities,
      (SELECT COUNT(*) FROM learning_resources r JOIN learning_activities a ON a.id=r.activity_id WHERE a.course_id=?1) AS resources,
      (SELECT COUNT(*) FROM learning_submission_snapshots WHERE course_id=?1 AND status='returned') AS returned,
      (SELECT COUNT(*) FROM learning_submission_snapshots WHERE course_id=?1) AS submissions`, courseId)
      .then(([row]) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)])));

    it('fits in one Google Classroom run, twice in a row', async () => {
      const target = course(students, assignments);
      for (let index = 1; index <= materials; index += 1) target.materials.set(`m${index}`, `Material ${index}`);
      for (let student = 1; student <= students; student += 1) for (let work = 1; work <= assignments; work += 1) {
        target.submissions.set(`w${work}/${target.id}-s${student}`, { state: 'RETURNED', at: '2026-08-17T12:00:00.000Z' });
      }
      const mapped = await mapCourse(await connection(), target.id);
      for (let index = 1; index <= linked; index += 1) await link(mapped, `${target.id}-s${index}`, await person(`Year ${index}`));
      for (const changedCount of [linked + assignments + materials + materials * 2 + linked * assignments, 0]) {
        classroom.calls.length = 0;
        await expect(sync(mapped)).resolves.toMatchObject({ status: 'succeeded', changedCount });
        // The course, two teacher and student lists, two activity lists, and the submissions.
        expect(classroom.calls.length).toBe(4 + Math.ceil(students / 100) + (linked === students ? 24 : linked));
        expect(await stored(mapped.courseId)).toEqual({
          people: linked, activities: assignments + materials, resources: materials * 2,
          returned: linked * assignments, submissions: linked * assignments,
        });
      }
    });

    it('fits in one Canvas run, asking for linked learners only', async () => {
      const canvas = new FakeCanvas(`https://canvas-year-${linked}.example`);
      const target = canvas.addCourse(`year-${nextId += 1}`, 'Year');
      target.assignments = assignments;
      target.students = Array.from({ length: students }, (_, index) => `1000000000000${1_000 + index}`);
      const learners = target.students.slice(-linked);
      for (const learner of learners) for (let work = 1; work <= assignments; work += 1) target.returned.add(`${work}/${learner}`);
      const { connectionId, courseId } = await canvasCourse(canvas, target.id);
      for (const learner of learners) {
        await linkLearningIdentity(db, {
          connectionId, provider: 'canvas', externalUserId: learner, personId: await person('Canvas Year'), actorPersonId: STAFF,
        });
      }
      for (const changedCount of [linked + assignments + linked * assignments, 0]) {
        canvas.calls.length = 0;
        canvas.submissionQueries.length = 0;
        await expect(syncCanvas(canvas, connectionId, target.id)).resolves.toMatchObject({ status: 'succeeded', changedCount });
        // The course, its people, assignments and quizzes, then 100 submissions a page.
        expect(canvas.calls.length).toBe(linked === 40 ? 28 : 14);
        expect(new Set(canvas.submissionQueries.flatMap((query) => query.getAll('student_ids[]')))).toEqual(new Set(learners));
        expect(await stored(courseId)).toEqual({
          people: linked, activities: assignments, resources: 0,
          returned: linked * assignments, submissions: linked * assignments,
        });
      }
    });
  });

  describe('a class whose submissions do not fit in one run', () => {
    const LINKED = 40;
    const WORK = 60;
    /** Synchronizes until nobody waits; every run must bring somebody new, and never lose anybody. */
    async function untilComplete(courseId: number, synchronize: () => Promise<unknown>, everyone = LINKED, work = WORK): Promise<readonly number[]> {
      const waiting: number[] = [];
      for (let round = 1; round <= 15; round += 1) {
        await expect(synchronize()).resolves.toMatchObject({ status: 'succeeded' });
        const postponed = (await leftOut(courseId))?.postponed ?? 0;
        const complete = await count(`SELECT COUNT(*) AS n FROM (SELECT enrollment_id FROM learning_submission_snapshots
          WHERE course_id=?1 GROUP BY enrollment_id HAVING COUNT(*)=${work}) complete`, courseId);
        waiting.push(postponed);
        expect(await count('SELECT COUNT(DISTINCT enrollment_id) AS n FROM learning_submission_snapshots WHERE course_id=?1', courseId)).toBe(complete);
        if (complete === everyone) return waiting;
      }
      throw new Error(`still incomplete after ${waiting.length} runs`);
    }

    async function canvasYear(host: string, people = LINKED, assignments = WORK) {
      const canvas = new FakeCanvas(`https://${host}.example`);
      const target = canvas.addCourse(`pages-${nextId += 1}`, 'Pages');
      target.assignments = assignments;
      target.students = Array.from({ length: people }, (_, index) => String(5_000 + index));
      for (const student of target.students) for (let work = 1; work <= assignments; work += 1) target.returned.add(`${work}/${student}`);
      const { connectionId, courseId } = await canvasCourse(canvas, target.id);
      const learners: number[] = [];
      for (const externalUserId of target.students) {
        learners.push(await person('Pages'));
        await linkLearningIdentity(db, { connectionId, provider: 'canvas', externalUserId, personId: learners.at(-1)!, actorPersonId: STAFF });
      }
      return { canvas, target, connectionId, courseId, learners, run: () => syncCanvas(canvas, connectionId, target.id) };
    }

    it('finishes on Canvas with 50 rows per page in the second run, and postponed people keep their status', async () => {
      const year = await canvasYear('canvas-fifty');
      await year.run();
      expect(await leftOut(year.courseId)).toEqual({ skipped: 0, withheld: 0 });
      // From now on Canvas sends half as much per page, and the first assignment is taken back for everyone.
      year.canvas.pageLimit = 50;
      for (const student of year.target.students) year.target.returned.delete(`1/${student}`);
      const returned = () => count(`SELECT COUNT(*) AS n FROM learning_submission_snapshots s JOIN learning_activities a ON a.id=s.activity_id
        WHERE s.course_id=?1 AND a.external_activity_id='assignment:1' AND s.status='returned'`, year.courseId);
      year.canvas.calls.length = 0;
      await expect(year.run()).resolves.toMatchObject({ status: 'succeeded', removedCount: 0 });
      expect(year.canvas.calls.length).toBeLessThanOrEqual(PAGES + 1);
      const { postponed = 0 } = (await leftOut(year.courseId))!;
      expect(postponed).toBeGreaterThan(0);
      expect(postponed).toBeLessThan(LINKED / 2);
      expect(await returned()).toBe(postponed);
      let told = 0;
      for (const personId of year.learners) {
        expect(await sees(personId)).toHaveLength(WORK + 1);
        const [shown] = await listLearningCoursesForLearner(db, { personId, nowEpochMs: Date.now() });
        if (hasOlderLearningStatus(shown)) told += 1;
      }
      // Exactly the people who wait are told that their status is older.
      expect(told).toBe(postponed);
      await year.run();
      expect(await returned()).toBe(0);
      // Three runs and the page of every member take 11 to 12 seconds on PostgreSQL in CI, too near the usual limit of 20.
    }, 60_000);

    it.each([50, 10])('reaches everyone on Canvas with %i rows per page', async (rowsPerPage) => {
      const year = await canvasYear(`canvas-rows-${rowsPerPage}`);
      year.canvas.pageLimit = rowsPerPage;
      const waiting = await untilComplete(year.courseId, year.run);
      expect(waiting.length).toBeLessThanOrEqual(rowsPerPage === 50 ? 2 : 14);
    });

    it('reaches everyone on Google Classroom with 50 rows per page', async () => {
      const target = course(LINKED, WORK);
      const mapped = await mapCourse(await connection(), target.id);
      for (let index = 1; index <= LINKED; index += 1) await link(mapped, `${target.id}-s${index}`, await person('Pages'));
      classroom.pageLimit = 50;
      try {
        expect((await untilComplete(mapped.courseId, () => sync(mapped))).length).toBeLessThanOrEqual(3);
      } finally { classroom.pageLimit = 100; }
    });

    it('goes around even when the provider has nothing to say about the people who come first', async () => {
      const target = course(LINKED, WORK);
      const mapped = await mapCourse(await connection(), target.id);
      for (let index = 1; index <= LINKED; index += 1) await link(mapped, `${target.id}-s${index}`, await person('Silent'));
      const silent = new Set(Array.from({ length: 25 }, (_, index) => `${target.id}-s${index + 1}`));
      const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith('/studentSubmissions') || !silent.has(url.searchParams.get('userId') ?? '')) return classroom.fetch(input, init);
        // Two pages without a single known assignment: it costs requests and leaves nothing to store.
        const unknown = Array.from({ length: 50 }, (_, index) => ({ id: `x${index}`, courseId: target.id, courseWorkId: `gone-${index}`, userId: url.searchParams.get('userId'), state: 'NEW' }));
        return new Response(JSON.stringify({ studentSubmissions: unknown, ...(url.searchParams.has('pageToken') ? {} : { nextPageToken: 'more' }) }), { headers: { 'content-type': 'application/json' } });
      };
      classroom.pageLimit = 50;
      const read = () => count('SELECT COUNT(DISTINCT enrollment_id) AS n FROM learning_submission_snapshots WHERE course_id=?1', mapped.courseId);
      try {
        for (let round = 1; round <= 3; round += 1) await sync(mapped, answer);
        expect(await read()).toBe(LINKED - silent.size);
      } finally { classroom.pageLimit = 100; }
    });

    /** Canvas where everyone wrote long answers. `characters` says how long, and `slow` people's pages arrive late. */
    async function canvasEssays(host: string, characters: (index: number) => number, slow = 0, people = LINKED, assignments = WORK) {
      const year = await canvasYear(host, people, assignments);
      const indexOf = (student: unknown) => Number(student) - 5_000;
      year.target.alter = (list, row) => (list === 'submissions' ? { ...row, body: 'x'.repeat(characters(indexOf(row.user_id))) } : row);
      const { fetch: answer } = year.canvas;
      Object.assign(year.canvas, {
        fetch: async (input: RequestInfo | URL) => {
          const asked = new URL(String(input)).searchParams.get('student_ids[]');
          if (asked !== null && indexOf(asked) < slow) await new Promise((resolve) => { setTimeout(resolve, 40); });
          return answer(input);
        },
      });
      return year;
    }

    it('does not leave the people who come first waiting for ever when their long answers arrive last', async () => {
      const year = await canvasEssays('canvas-slow-essays', (index) => (index < 10 ? 10_000 : 4_000), 10);
      // Every page of the run is used, so nothing can be read a second time.
      year.canvas.pageLimit = 62;
      expect((await untilComplete(year.courseId, year.run)).length).toBeLessThanOrEqual(3);
    });

    it('reads fewer people at once when the answers of one group are too long for a run', async () => {
      const year = await canvasEssays('canvas-long-essays', () => 9_500, 0, 57, 80);
      expect((await untilComplete(year.courseId, year.run, 57, 80)).length).toBeLessThanOrEqual(5);
    });

    it('counts the rows of work that is left out when it plans the pages of a run', async () => {
      const year = await canvasYear('canvas-hidden-rows');
      year.canvas.pageLimit = 50;
      year.target.alter = (list, row) => (list === 'assignments' && Number(row.id) > WORK / 2 ? { ...row, visible_to_everyone: undefined } : row);
      expect((await untilComplete(year.courseId, year.run, LINKED, WORK / 2)).length).toBeLessThanOrEqual(2);
    });

    it('stops instead of reporting success while the people who come first never fit', async () => {
      const year = await canvasYear('canvas-first-never-fits');
      const { fetch: answer } = year.canvas;
      // Whoever reads the first person gets a next page for ever; the others are answered as usual.
      let extra = 2;
      const canvas = Object.assign(Object.create(year.canvas), {
        origin: year.canvas.origin,
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.searchParams.get('student_ids[]') !== '5000') return answer(input);
          const body = url.searchParams.has('page') ? '[]' : await (await answer(input)).text();
          await new Promise((resolve) => { setTimeout(resolve, 10); });
          url.searchParams.set('page', String(extra += 1));
          return new Response(body, { headers: { link: `<${url}>; rel="next"` } });
        },
      }) as FakeCanvas;
      await expect(syncCanvas(canvas, year.connectionId, year.target.id)).rejects.toMatchObject({ code: 'pagination_limit' });
    });

    it('stays right when the class changes, fails, or is synchronized twice between two parts', async () => {
      const year = await canvasYear('canvas-between-parts');
      await year.run();
      year.canvas.pageLimit = 50;
      await year.run();
      const [{ next }] = await rows('SELECT MAX(continue_from) AS next FROM learning_sync_runs WHERE course_id=?1', year.courseId);
      const waiting = year.learners.indexOf(Number(next));
      expect(waiting).toBeGreaterThan(0);
      const leaving = year.learners[waiting];
      const account = year.target.students[waiting];

      // The account of the person who comes next now belongs to somebody else.
      const course = (await getLearningStaffCourse(db, year.courseId))!;
      const old = (await listLearningStaffLinks(db, course)).find((row) => row.personId === leaving)!;
      expect(await unlinkLearningIdentity(db, {
        connectionId: year.connectionId, identityLinkId: old.identityLinkId, externalUserId: account,
        personId: leaving, version: old.version, actorPersonId: STAFF,
      })).not.toBeNull();
      const newcomer = await person('Between');
      await linkLearningIdentity(db, { connectionId: year.connectionId, provider: 'canvas', externalUserId: account, personId: newcomer, actorPersonId: STAFF });
      expect(await sees(leaving)).toEqual([]);
      expect(await sees(newcomer)).toEqual([]);
      // Meanwhile one assignment is limited to one student, and another is taken back for everyone.
      year.target.individually.set(3, [account]);
      for (const student of year.target.students) year.target.returned.delete(`2/${student}`);

      const before = await everythingStored(year.courseId);
      const { fetch: answer } = year.canvas;
      const failing = Object.assign(Object.create(year.canvas), {
        origin: year.canvas.origin,
        fetch: async (input: RequestInfo | URL) => (new URL(String(input)).searchParams.get('page') === '3'
          ? new Response('{}', { status: 503 }) : answer(input)),
      }) as FakeCanvas;
      await expect(syncCanvas(failing, year.connectionId, year.target.id)).rejects.toMatchObject({ code: 'provider_unavailable' });
      expect(await everythingStored(year.courseId)).toEqual(before);

      const both = await Promise.allSettled([year.run(), year.run()]);
      expect(both.filter((run) => run.status === 'fulfilled').length).toBeGreaterThan(0);
      // A notification from Canvas in between is one more run, and continues at the same place.
      await syncCanvas(year.canvas, year.connectionId, year.target.id, 'notification');
      await year.run();
      expect(await sees(leaving)).toEqual([]);
      const expected = Array.from({ length: WORK }, (_, index) => index + 1).filter((work) => work !== 3)
        .map((work) => `Assignment ${work}:${work === 2 ? 'not_submitted' : 'returned'}`).sort();
      for (const learner of [...year.learners.filter((id) => id !== leaving), newcomer]) {
        expect([...await sees(learner)].filter((line) => !line.startsWith('course:')).sort()).toEqual(expected);
      }
    });

    it('counts an unreadable status once although its page was read again with fewer people', async () => {
      const year = await canvasYear('canvas-read-again');
      year.canvas.pageLimit = 10;
      year.target.alter = (list, row) => (list === 'submissions' && row.id === '1-5000' ? { ...row, workflow_state: 7 } : row);
      await year.run();
      expect(year.canvas.submissionQueries.filter((query) => query.get('student_ids[]') === '5000' && !query.has('page')).length).toBe(2);
      expect((await leftOut(year.courseId))?.skipped).toBe(1);
    });

    it('writes a class of 500 people in time while most of them wait', async () => {
      const canvas = new FakeCanvas('https://canvas-five-hundred.example');
      const target = canvas.addCourse(`many-${nextId += 1}`, 'Many');
      target.assignments = WORK;
      const { connectionId, courseId } = await canvasCourse(canvas, target.id);
      const from = nextId;
      nextId += 501;
      target.students = Array.from({ length: 500 }, (_, index) => String(from + 1 + index));
      const everybody = 'WITH RECURSIVE n(i) AS (SELECT CAST(?1 AS INTEGER)+1 UNION ALL SELECT i+1 FROM n WHERE i<CAST(?1 AS INTEGER)+500)';
      await run(`${everybody} INSERT INTO people (id,display_name,email,role) SELECT i,'Many','many-' || i || '@example.test','member' FROM n`, from);
      await run(`${everybody} INSERT INTO learning_identity_links (campus_id,connection_id,external_user_id,person_id,status)
        SELECT 1,CAST(?2 AS INTEGER),CAST(i AS TEXT),i,'active' FROM n`, from, connectionId);
      await syncCanvas(canvas, connectionId, target.id);
      // Everybody has a status from earlier runs.
      await run(`INSERT INTO learning_submission_snapshots
          (campus_id,course_id,activity_id,activity_kind,enrollment_id,status,late,attempt_number,synced_at)
        SELECT 1,a.course_id,a.id,a.kind,e.id,'not_submitted',0,0,'2026-08-17T12:00:00.000Z'
        FROM learning_activities a CROSS JOIN learning_enrollments e
        WHERE a.course_id=?1 AND e.course_id=?1 AND NOT EXISTS (SELECT 1 FROM learning_submission_snapshots s
          WHERE s.activity_id=a.id AND s.enrollment_id=e.id)`, courseId);
      const started = Date.now();
      await expect(syncCanvas(canvas, connectionId, target.id)).resolves.toMatchObject({ status: 'succeeded', removedCount: 0 });
      // Far above what it takes, and below a run's limit, which it used to exceed on D1.
      expect(Date.now() - started).toBeLessThan(18_000);
      expect((await leftOut(courseId))?.postponed).toBeGreaterThan(400);
      expect(await count('SELECT COUNT(*) AS n FROM learning_submission_snapshots WHERE course_id=?1', courseId)).toBe(500 * WORK);
    }, 60_000);

    it.each([[0, 1], [1, 1], [0, 10], [1, 10]])('reads a Google class whose first page of submissions has %i rows, with %i linked', async (firstRows, people) => {
      const target = course(people, WORK);
      const mapped = await mapCourse(await connection(), target.id);
      const learners: number[] = [];
      for (let index = 1; index <= people; index += 1) {
        learners.push(await person('Short Page'));
        await link(mapped, `${target.id}-s${index}`, learners.at(-1)!);
      }
      const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith('/studentSubmissions')) return classroom.fetch(input, init);
        const token = url.searchParams.get('pageToken');
        url.searchParams.delete('pageToken');
        const { studentSubmissions: list } = await (await classroom.fetch(url, init)).json() as { studentSubmissions: unknown[] };
        return new Response(JSON.stringify(token === null
          ? { ...(firstRows === 0 ? {} : { studentSubmissions: list.slice(0, firstRows) }), nextPageToken: 'rest' }
          : { studentSubmissions: list.slice(firstRows) }), { headers: { 'content-type': 'application/json' } });
      };
      const waiting = await untilComplete(mapped.courseId, () => sync(mapped, answer), people);
      expect(waiting.length).toBeLessThanOrEqual(people);
      for (const learner of learners) expect(await sees(learner)).toHaveLength(WORK + 1);
    });

    it('reads a small class with much work for selected students at 20 rows per page', async () => {
      const target = course(2, 800);
      for (let work = WORK + 1; work <= 800; work += 1) target.individually.set(`w${work}`, [`${target.id}-s2`]);
      const mapped = await mapCourse(await connection(), target.id);
      await link(mapped, `${target.id}-s1`, await person('Selected Work'));
      const small = async (input: RequestInfo | URL, init?: RequestInit) => {
        classroom.pageLimit = String(input).includes('studentSubmissions') ? 20 : 100;
        try { return await classroom.fetch(input, init); } finally { classroom.pageLimit = 100; }
      };
      expect(await untilComplete(mapped.courseId, () => sync(mapped, small), 1)).toEqual([0]);
    });

    it.each(['requests', 'bytes', 'time'])('ends at the limit of %s when the pages of one person never end', async (limit) => {
      const target = course(1, WORK);
      const mapped = await mapCourse(await connection(), target.id);
      await link(mapped, `${target.id}-s1`, await person('Endless'));
      let pages = 0;
      const started = Date.now();
      const clock = vi.spyOn(Date, 'now');
      const endless = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).includes('/studentSubmissions')) {
          const other = await classroom.fetch(input, init);
          // The other lists count for the same limit.
          if (limit !== 'bytes' || !String(input).includes('/students')) return other;
          return new Response((await other.text()).padEnd(1_000_000), other);
        }
        pages += 1;
        if (limit === 'time') clock.mockReturnValue(started + pages * 5_000);
        return new Response(JSON.stringify({
          studentSubmissions: [], nextPageToken: `page-${pages}`,
        }).padEnd(limit === 'bytes' ? 1_000_000 : 0), { headers: { 'content-type': 'application/json' } });
      };
      try {
        await expect(sync(mapped, endless)).rejects.toMatchObject({ code: limit === 'time' ? 'timeout' : 'pagination_limit' });
      } finally { clock.mockRestore(); }
      if (limit === 'time') expect(pages).toBeLessThanOrEqual(6);
      else if (limit === 'bytes') expect(pages).toBe(10);
      else expect(pages).toBeGreaterThan(30);
      expect(pages).toBeLessThanOrEqual(PAGES);
    });

    it('still says so when not even one person fits', async () => {
      const target = course(2, 1_000);
      const mapped = await mapCourse(await connection(), target.id);
      await link(mapped, `${target.id}-s1`, await person('Too Much'));
      const small = async (input: RequestInfo | URL, init?: RequestInit) => {
        classroom.pageLimit = String(input).includes('studentSubmissions') ? 20 : 100;
        try { return await classroom.fetch(input, init); } finally { classroom.pageLimit = 100; }
      };
      await expect(sync(mapped, small)).rejects.toMatchObject({ code: 'pagination_limit' });
      expect(await sees(await person('Nobody'))).toEqual([]);
    });
  });

  it('asks staff to authorize Canvas again after the upgrade, and members keep their courses meanwhile', async () => {
    const canvas = new FakeCanvas('https://canvas-earlier.example');
    const target = canvas.addCourse(`earlier-${nextId += 1}`, 'Earlier');
    target.assignments = 1;
    target.students = ['55'];
    target.returned.add('1/55');
    const { connectionId } = await canvasCourse(canvas, target.id, CANVAS_EARLIER_SCOPES);
    const learner = await person('Earlier');
    await linkLearningIdentity(db, { connectionId, provider: 'canvas', externalUserId: '55', personId: learner, actorPersonId: STAFF });
    // The way every production trigger runs, including what happens to the connection afterwards.
    vi.stubGlobal('fetch', canvas.fetch);
    const synchronize = () => reconcileLearningProviderCourse({
      LEARNING_CREDENTIAL_KEYS: KEY_SECRET, CANVAS_OAUTH_CLIENT_ID: 'canvas-client', CANVAS_OAUTH_CLIENT_SECRET: 'made-up-secret',
      CANVAS_ALLOWED_ORIGINS: JSON.stringify([canvas.origin]),
    } as LearningSynchronizationEnv, db, {
      connectionId, provider: 'canvas', externalCourseId: target.id, trigger: 'manual', maxProviderPages: PAGES / 2,
    });
    const connectionState = async () => (await rows('SELECT status FROM learning_provider_connections WHERE id=?1', connectionId))[0].status;
    try {
      await synchronize();
      const before = await sees(learner);
      expect(before).toContain('Assignment 1:returned');
      canvas.scopes = CANVAS_EARLIER_SCOPES;
      await expect(synchronize()).rejects.toMatchObject({ code: 'permission_denied', connectionAccepted: true });
      expect(await connectionState()).toBe('active');
      expect(await sees(learner)).toEqual(before);
      expect((await getLearningSetupState(scopeDatabase(db, 1))).lastSyncError)
        .toEqual({ code: 'permission_denied', courseName: 'Earlier' });
      // A sign-in that Canvas refuses altogether still takes the connection out of use.
      canvas.tokenRefused = true;
      await expect(synchronize()).rejects.toMatchObject({ code: 'authentication_required', connectionAccepted: false });
      expect(await connectionState()).toBe('error');
    } finally { vi.unstubAllGlobals(); }
  });

  it('reads a class as one list when that is cheaper, and stores nothing about classmates', async () => {
    const target = course(60, 30);
    for (let student = 1; student <= 60; student += 1) turnIn(target, student);
    const mapped = await mapCourse(await connection(), target.id);
    const linked = Array.from({ length: 45 }, (_, index) => `${target.id}-s${index + 1}`);
    for (const id of linked) await link(mapped, id, await person('Most'));
    classroom.submissionReads.length = 0;
    await expect(sync(mapped)).resolves.toMatchObject({ status: 'succeeded' });
    expect(new Set(classroom.submissionReads)).toEqual(new Set([null]));
    expect((await rows(`SELECT DISTINCT link.external_user_id AS id FROM learning_submission_snapshots s
      JOIN learning_enrollments e ON e.id=s.enrollment_id JOIN learning_identity_links link ON link.id=e.identity_link_id
      WHERE s.course_id=?1`, mapped.courseId)).map((row) => row.id).sort()).toEqual([...linked].sort());
    const kept = JSON.stringify([
      await rows('SELECT * FROM learning_enrollments WHERE course_id=?1', mapped.courseId),
      await rows('SELECT * FROM learning_activity_events WHERE course_id=?1', mapped.courseId),
      await rows('SELECT * FROM learning_sync_runs WHERE course_id=?1', mapped.courseId),
    ]);
    for (let student = 46; student <= 60; student += 1) expect(kept).not.toContain(`${target.id}-s${student}`);
  });
}
