// Who may see whose coursework, checked against a real database and a made-up Classroom.
// Runs unchanged on D1 (test/learningLinks.test.ts) and PostgreSQL (test/pg/learningLinks.test.ts).
import { beforeAll, describe, expect, it } from 'vitest';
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
import { listLearningSyncTargets } from '../../src/lib/learningSyncOrchestration';
import { FakeClassroom, type FakeCourse } from './fakeClassroom';

const KEY_SECRET = JSON.stringify({
  currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(31))) },
});
const CLIENT = { clientId: 'client.apps.googleusercontent.com', clientSecret: 'made-up-client-secret' };
const STAFF = 610_001;
const NORTH = 610_002;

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
      signal: new AbortController().signal, maxProviderPages: 42,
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
    const large = course(1, 19);
    const small = course(1);
    large.name = 'Year Course';
    const mappedLarge = await mapCourse(connectionId, large.id, campus);
    const mappedSmall = await mapCourse(connectionId, small.id, campus);
    const learner = await person('Year Learner', campus);
    turnIn(large, 1);
    await link(mappedLarge, `${large.id}-s1`, learner);
    await sync(mappedLarge);
    const before = await sees(learner, campus);
    expect(before).toHaveLength(20);
    large.work.set('w20', 'One too many');
    await expect(sync(mappedLarge)).rejects.toMatchObject({ code: 'pagination_limit' });
    await sync(mappedSmall);
    const error = async () => (await getLearningSetupState(scopeDatabase(db, campus))).lastSyncError;
    expect(await error()).toEqual({ code: 'pagination_limit', courseName: 'Year Course' });
    // Members keep the last complete result, and the message goes away once the course fits again.
    expect(await sees(learner, campus)).toEqual(before);
    large.work.delete('w20');
    await sync(mappedLarge);
    expect(await error()).toBeNull();
  });
}
