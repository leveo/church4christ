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
} from '../../src/lib/learningDb';
import { encodeGoogleCredential, GOOGLE_CLASSROOM_SCOPES } from '../../src/lib/learningGoogleAuth';
import { mapSelectedGoogleClassroomCourse } from '../../src/lib/learningGoogleAdmin';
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
  LEARNING_SYNC_RUN_LIMITS, listLearningSyncTargets, reconcileLearningProviderCourse, type LearningSynchronizationEnv,
} from '../../src/lib/learningSyncOrchestration';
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

  const syncCanvas = async (canvas: FakeCanvas, connectionId: number, externalCourseId: string) => reconcileCanvasCourse(db, {
    connectionId, externalCourseId, trigger: 'manual', clientId: 'canvas-client', clientSecret: 'made-up-secret',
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
  const unlink = (target: LearningStaffCourse, identityLinkId: number) => unlinkLearningIdentity(db, {
    connectionId: target.connectionId, identityLinkId, actorPersonId: STAFF,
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
        connectionId: mapped.connectionId, identityLinkId: created.identityLinkId, actorPersonId: STAFF,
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
      const suggest = async (...emails: string[]) => [...(await suggestLearningPeople(db, {
        connectionId: mapped.connectionId, emails,
      }))].map(([email, found]) => [email, found.personId]);
      expect(await suggest('verified-owner@example.test', 'legacy-owner@example.test', 'same-name@example.test'))
        .toEqual([['verified-owner@example.test', verified]]);
      await link(mapped, `${target.id}-s1`, verified);
      expect(await suggest('verified-owner@example.test')).toEqual([]);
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

      expect(await unlink(mapped, created.identityLinkId)).toEqual({ externalUserId: `${target.id}-s1`, personId: learner });
      expect(await unlink(mapped, created.identityLinkId)).toBeNull();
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
      await unlink(mapped, created.identityLinkId);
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
          await unlink(mapped, created.identityLinkId);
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
      target.students.shift();
      await sync(mapped);
      expect(await sees(learner)).toEqual([]);
    });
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
      target.materials = materials;
      target.students = Array.from({ length: students }, (_, index) => `1000000000000${1_000 + index}`);
      const learners = target.students.slice(-linked);
      for (const learner of learners) for (let work = 1; work <= assignments; work += 1) target.returned.add(`${work}/${learner}`);
      const { connectionId, courseId } = await canvasCourse(canvas, target.id);
      for (const learner of learners) {
        await linkLearningIdentity(db, {
          connectionId, provider: 'canvas', externalUserId: learner, personId: await person('Canvas Year'), actorPersonId: STAFF,
        });
      }
      for (const changedCount of [linked + assignments + materials * 2 + linked * assignments, 0]) {
        canvas.calls.length = 0;
        canvas.submissionQueries.length = 0;
        await expect(syncCanvas(canvas, connectionId, target.id)).resolves.toMatchObject({ status: 'succeeded', changedCount });
        // The course, its people, modules, assignments and quizzes, then 100 submissions a page.
        expect(canvas.calls.length).toBe(linked === 40 ? 29 : 15);
        expect(new Set(canvas.submissionQueries.flatMap((query) => query.getAll('student_ids[]')))).toEqual(new Set(learners));
        expect(await stored(courseId)).toEqual({
          people: linked, activities: assignments + materials, resources: materials,
          returned: linked * assignments, submissions: linked * assignments,
        });
      }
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
      // An account that Canvas refuses altogether still takes the connection out of use.
      canvas.scopes = [];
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
