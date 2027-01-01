// A newcomer card is stored once in the campus of the visit, also when its contact details need
// a check, and every campus uses the same statuses and fields. D1 and PostgreSQL. Made-up data.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import type { DbBackend } from '../../src/lib/dbProvider';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { createNewcomerObservationIntent, storeNewcomerCard } from '../../src/lib/identityBusinessIntent';
import {
  addNewcomerNote, assignNewcomer, changeNewcomerStatus, createNewcomerField, createNewcomerStatus, createNewcomerSubmission,
  createNewcomerVisitor, findNewcomerDuplicateHints, getNewcomerDetail, linkNewcomerPerson, listNewcomerAdminConfiguration,
  listNewcomerFormDefinition, listNewcomerQueue, listNewcomerStaffStatuses, scheduleNewcomerFollowUp, updateNewcomerField,
  updateNewcomerStatus,
} from '../../src/lib/newcomerDb';
import { consumeNewcomerPublicRateLimit } from '../../src/lib/newcomerHttp';
import type { ValidatedNewcomerIntake } from '../../src/lib/newcomerValidation';
import type { SessionUser } from '../../src/lib/types';

const NORTH = 2;
const MEMBER = 9801;
const STAFF = 9802;
const VARS = {
  IDENTITY_VERIFICATION_SECRET: 'newcomer-card-verification-secret-at-least-thirty-two',
  IDENTITY_SOURCE_KEY_SECRET: 'newcomer-card-stable-source-key-at-least-thirty-two',
  IDENTITY_SOURCE_KEY_ID: 'v1',
};

const person = (id: number, extra: Partial<SessionUser>): SessionUser => ({
  id, email: `person${id}@example.test`, displayName: `Person ${id}`, role: 'member', isAdmin: false, isEditor: false,
  finance: 0, memberTeamIds: [], leaderTeamIds: [], lang: 'en', isSuperAdmin: false, adminAreas: [], ...extra,
});
const staff = person(STAFF, { adminAreas: ['newcomers', 'people'] });
const campusAdmin = person(STAFF, { role: 'admin', isAdmin: true, adminAreas: ['newcomers', 'people'] });
const superAdmin = person(9803, { role: 'admin', isAdmin: true, isSuperAdmin: true });

const intake = (extra: Partial<ValidatedNewcomerIntake> = {}): ValidatedNewcomerIntake => ({
  name: 'Robin Guest', email: 'robin.guest@example.test', phone: null, locale: 'en', visitDate: '2032-01-04',
  serviceTypeId: null, contactConsent: true, answers: [], ...extra,
});

export function newcomerCardCases(open: () => AppDb, backend: DbBackend, guide: string) {
  const north = () => scopeDatabase(open(), NORTH);
  const main = () => scopeDatabase(open(), 1);
  const store = (card: ValidatedNewcomerIntake, campusId = 1, intentId: string = crypto.randomUUID()) =>
    storeNewcomerCard(open(), VARS, { campusId, intentId, backend, intake: card });
  const cards = async () => (await open()
    .prepare('SELECT id, name, email, phone, linked_person_id, campus_id FROM newcomer_submissions ORDER BY created_at, id')
    .all<{ id: string; name: string; linked_person_id: number | null; campus_id: number }>()).results;
  const queue = async (db: AppDb) => (await listNewcomerQueue(db, staff, 'en', { page: 1, limit: 50 }, '2032-01-05')).rows;

  async function clean() {
    const db = open();
    for (const sql of [
      'DELETE FROM identity_newcomer_intents', "DELETE FROM newcomer_submissions", 'DELETE FROM newcomer_rate_limits',
      'DELETE FROM newcomer_fields WHERE id > 7', 'DELETE FROM newcomer_statuses WHERE id > 5',
    ]) await db.prepare(sql).run();
  }

  describe('newcomer cards', () => {
    beforeEach(async () => {
      await clean();
      const db = open();
      await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING").run();
      for (const id of [MEMBER, STAFF]) {
        await db.prepare("INSERT INTO people (id, display_name, email, home_campus_id) VALUES (?1, ?2, ?3, 1) ON CONFLICT DO NOTHING")
          .bind(id, `Person ${id}`, `person${id}@example.test`).run();
        for (const campus of [1, NORTH]) {
          await db.prepare("INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (?1, ?2, 1) ON CONFLICT DO NOTHING").bind(campus, id).run();
        }
      }
      // The grant is given in the campus, as the campus access page does; the person row has none.
      await db.prepare("UPDATE campus_memberships SET admin_areas = 'newcomers', active = 1 WHERE person_id = ?1").bind(STAFF).run();
      const contact = await upsertContactPoint(db, { kind: 'email', value: `person${MEMBER}@example.test` });
      await ensureActivePersonContactLink(db, { personId: MEMBER, contactPointId: contact.id, kind: 'email', source: 'test' });
      return clean; // leaves the shared statuses and fields as they were
    });

    it('are stored without a link when the contact details need a check, and staff can link them', async () => {
      await store(intake({ email: `person${MEMBER}@example.test` }));
      const [row] = await queue(main());
      expect(row).toMatchObject({ name: 'Robin Guest', linkedPersonId: null, statusId: 1 });
      const hints = await findNewcomerDuplicateHints(main(), staff, { email: row.email, phone: null, excludeSubmissionId: row.id });
      expect(hints).toEqual([{ kind: 'person_live', id: MEMBER }]);
      await linkNewcomerPerson(main(), staff, { submissionId: row.id, expectedVersion: 0, personId: MEMBER, operationId: crypto.randomUUID() });
      expect((await queue(main()))[0].linkedPersonId).toBe(MEMBER);
    });

    it('are stored on every visit, and staff can create a visitor from the later one', async () => {
      await store(intake());
      await store(intake({ visitDate: '2032-01-11' }));
      await store(intake({ email: null, phone: '+12025550161' }));
      await store(intake({ email: null, phone: '+12025550161' }));
      const rows = await cards();
      expect(rows).toHaveLength(4);
      expect(rows.filter((row) => row.linked_person_id === null)).toHaveLength(2);
      const later = (await queue(main())).find((row) => row.email && row.linkedPersonId === null)!;
      const hints = await findNewcomerDuplicateHints(main(), staff, { email: later.email, phone: null, excludeSubmissionId: later.id });
      expect(hints.map((hint) => hint.kind)).toEqual(['submission_open']);
      const visitor = await createNewcomerVisitor(main(), campusAdmin, { submissionId: later.id, expectedVersion: 0, operationId: crypto.randomUUID() });
      expect((await queue(main())).find((row) => row.id === later.id)?.linkedPersonId).toBe(visitor.personId);
    });

    it('show the person and the first cards when a contact has many', async () => {
      const email = `person${MEMBER}@example.test`;
      for (let n = 0; n < 27; n++) {
        await createNewcomerSubmission(main(), staff, 'staff', intake({ email }), { backend, operationId: crypto.randomUUID() });
      }
      const ids = (await cards()).map((row) => row.id).sort();
      expect(ids).toHaveLength(27);
      const hints = await findNewcomerDuplicateHints(main(), staff, { email, phone: null, excludeSubmissionId: ids[0] });
      expect(hints[0]).toEqual({ kind: 'person_live', id: MEMBER });
      expect(hints.slice(1).map((hint) => hint.id)).toEqual(ids.slice(1, 25));
    });

    it('are stored without a link, with one log line and no personal data, when the identity part fails', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await storeNewcomerCard(open(), {}, { campusId: 1, intentId: crypto.randomUUID(), backend, intake: intake() });
        expect(log.mock.calls).toEqual([['newcomer card: identity step failed (identity_source_key_secret_invalid)']]);
        log.mockClear();
        // Needs a check, which is no fault, also when the same card arrives again before it is stored.
        const again = intake({ email: `person${MEMBER}@example.test` });
        const intentId = crypto.randomUUID();
        for (let n = 0; n < 2; n++) {
          expect(await createNewcomerObservationIntent(open(), VARS, { campusId: 1, intentId, backend, intake: again })).toEqual({ status: 'review' });
        }
        await store(again, 1, intentId);
        const broken = (target: AppDb, part: string): AppDb => ({
          prepare: (sql) => {
            if (sql.includes(part)) throw new Error('fault for robin.guest@example.test');
            return target.prepare(sql);
          },
          batch: (statements) => target.batch(statements),
        });
        expect(log).not.toHaveBeenCalled();
        for (const part of ['FROM identity_source_key_config', 'INSERT INTO contact_points']) {
          await storeNewcomerCard(broken(open(), part), VARS, { campusId: 1, intentId: crypto.randomUUID(), backend, intake: intake() });
        }
        expect(log.mock.calls).toEqual([
          ['newcomer card: identity step failed (unexpected_error)'], ['newcomer card: identity step failed (identity_contact_write_failed)'],
        ]);
      } finally { log.mockRestore(); }
      expect((await cards()).map((row) => row.linked_person_id)).toEqual([null, null, null, null]);
    });

    it('are stored once when the same card arrives twice at the same time', async () => {
      for (const card of [intake(), intake({ email: `person${MEMBER}@example.test` })]) {
        const id = crypto.randomUUID();
        await Promise.all([store(card, 1, id), store(card, 1, id)]);
        await store(card, 1, id);
        expect((await cards()).filter((row) => row.id === id)).toHaveLength(1);
      }
      expect(await cards()).toHaveLength(2);
    });

    it('fail loudly when nothing was stored', async () => {
      // The form changed after the page was opened: a required answer is missing.
      await createNewcomerField(main(), superAdmin, {
        key: 'needed', type: 'text', required: true, active: true, sort: 10, labelEn: 'Needed', labelZh: '必填', helpEn: null, helpZh: null, options: [],
      });
      await expect(store(intake())).rejects.toThrow();
      expect(await cards()).toEqual([]);
    });

    it('work in a second campus from the form to the follow-up, and only there', async () => {
      const db = north();
      await createNewcomerField(main(), superAdmin, {
        key: 'story', type: 'text', required: false, active: true, sort: 10, labelEn: 'Story', labelZh: '故事', helpEn: null, helpZh: null, options: [],
      });
      const definition = await listNewcomerFormDefinition(db, backend, 'en');
      const story = definition.fields.find((field) => field.key === 'story')!;
      expect(definition).toEqual(await listNewcomerFormDefinition(main(), backend, 'en'));

      await store(intake({ answers: [{ fieldId: story.id, value: 'Moved here' }] }), NORTH);
      await store(intake({ name: 'Second Visit' }), NORTH);
      const added = await createNewcomerSubmission(db, staff, 'staff', intake({ name: 'By Hand', email: null, phone: '+12025550162' }),
        { backend, operationId: crypto.randomUUID() });
      expect((await cards()).map((row) => Number(row.campus_id))).toEqual([NORTH, NORTH, NORTH]);
      expect((await queue(db)).map((row) => row.name).sort()).toEqual(['By Hand', 'Robin Guest', 'Second Visit']);
      expect(await queue(main())).toEqual([]);

      const step = async (run: (expectedVersion: number, operationId: string) => Promise<{ version: number }>, at: number) =>
        expect((await run(at, crypto.randomUUID())).version).toBe(at + 1);
      const submissionId = added.id;
      const statuses = await listNewcomerStaffStatuses(db, backend, staff, 'en');
      const contacted = statuses.find((status) => !status.initial && status.category === 'open')!;
      const closed = statuses.filter((status) => status.category === 'closed');
      await step((expectedVersion, operationId) => assignNewcomer(db, staff, { submissionId, expectedVersion, assigneePersonId: STAFF, operationId }), 0);
      await step((expectedVersion, operationId) => changeNewcomerStatus(db, staff, { submissionId, expectedVersion, statusId: contacted.id, operationId }), 1);
      await step((expectedVersion, operationId) => scheduleNewcomerFollowUp(db, staff, { submissionId, expectedVersion, followUpDate: '2032-01-08', operationId }), 2);
      await step((expectedVersion, operationId) => addNewcomerNote(db, staff, { submissionId, expectedVersion, body: 'Called', operationId }), 3);
      const detail = (await getNewcomerDetail(db, backend, staff, submissionId, 'en'))!;
      expect(detail.submission).toMatchObject({ assigneePersonId: STAFF, statusId: contacted.id, nextFollowUpDate: '2032-01-08' });
      expect(detail.notes.items.map((note) => note.body)).toEqual(['Called']);
      expect(detail.activity.items).toHaveLength(5);
      const closedAt = async () => (await getNewcomerDetail(db, backend, staff, submissionId, 'en'))!.submission.closedAt;
      let version = 4;
      for (const status of closed) {
        await step((expectedVersion, operationId) => changeNewcomerStatus(db, staff, { submissionId, expectedVersion, statusId: status.id, operationId }), version++);
        expect(await closedAt()).not.toBeNull();
      }
      await step((expectedVersion, operationId) => changeNewcomerStatus(db, staff, { submissionId, expectedVersion, statusId: contacted.id, operationId }), version);
      expect(await closedAt()).toBeNull();
      const visitor = (await queue(db)).find((row) => row.name === 'Robin Guest')!;
      expect((await getNewcomerDetail(db, backend, staff, visitor.id, 'en'))?.answers.map((answer) => answer.value)).toEqual(['Moved here']);
      expect(await getNewcomerDetail(main(), backend, staff, submissionId, 'en')).toBeNull();
      for (const table of ['newcomer_answers', 'newcomer_notes', 'newcomer_activity']) {
        const { results } = await open().prepare(`SELECT DISTINCT campus_id FROM ${table}`).all<{ campus_id: number }>();
        expect([table, results.map((row) => Number(row.campus_id))]).toEqual([table, [NORTH]]);
      }
    });

    it('are assigned only to somebody who may work on them in the campus of the card', async () => {
      const db = north();
      const { id: submissionId } = await createNewcomerSubmission(db, staff, 'staff', intake({ name: 'By Hand' }), { backend, operationId: crypto.randomUUID() });
      const assign = (assigneePersonId: number) =>
        assignNewcomer(db, staff, { submissionId, expectedVersion: 0, assigneePersonId, operationId: crypto.randomUUID() });
      const refused = { name: 'NewcomerConflictError' };
      await expect(assign(MEMBER)).rejects.toMatchObject(refused);
      for (const lost of ["admin_areas = ''", "admin_areas = 'newcomers', active = 0"]) {
        await open().prepare(`UPDATE campus_memberships SET ${lost} WHERE person_id = ?1 AND campus_id = 2`).bind(STAFF).run();
        await expect(assign(STAFF)).rejects.toMatchObject(refused); // the grant in the main campus does not count
      }
      await open().prepare('UPDATE campus_memberships SET active = 1 WHERE person_id = ?1').bind(STAFF).run();
      expect((await assign(STAFF)).version).toBe(1);
      // A super administrator needs no grant, but has to belong to the campus.
      await open().prepare("UPDATE people SET role = 'admin', super_admin = 1 WHERE id = ?1").bind(MEMBER).run();
      try {
        const next = (operationId: string) => assignNewcomer(db, staff, { submissionId, expectedVersion: 1, assigneePersonId: MEMBER, operationId });
        await open().prepare('DELETE FROM campus_memberships WHERE campus_id = 2 AND person_id = ?1').bind(MEMBER).run();
        await expect(next(crypto.randomUUID())).rejects.toMatchObject(refused);
        await open().prepare('INSERT INTO campus_memberships (campus_id, person_id) VALUES (2, ?1)').bind(MEMBER).run();
        expect((await next(crypto.randomUUID())).version).toBe(2);
      } finally {
        await open().prepare("UPDATE people SET role = 'member', super_admin = 0 WHERE id = ?1").bind(MEMBER).run();
      }
    });

    it('create a visitor in the campus of the card, and nothing when the address is in use', async () => {
      const db = north();
      const add = async (email: string) => (await createNewcomerSubmission(db, staff, 'staff', intake({ email }), { backend, operationId: crypto.randomUUID() })).id;
      const create = async (email: string) =>
        createNewcomerVisitor(db, campusAdmin, { submissionId: await add(email), expectedVersion: 0, operationId: crypto.randomUUID() });
      const { personId } = await create('north.visitor@example.test');
      const { results } = await open().prepare('SELECT campus_id FROM campus_memberships WHERE person_id = ?1').bind(personId).all<{ campus_id: number }>();
      expect(results.map((row) => Number(row.campus_id))).toEqual([NORTH]);
      const people = () => open().prepare('SELECT COUNT(*) AS n FROM people').first<number>('n');
      const before = await people();
      await expect(create(`person${MEMBER}@example.test`)).rejects.toThrow();
      expect(await people()).toBe(before);
      await open().prepare('DELETE FROM newcomer_submissions').run();
      await open().prepare('DELETE FROM people WHERE id = ?1').bind(personId).run();
    });

    it('need few enough queries for one request', async () => {
      let queries = 0;
      const counted = (target: AppDb): AppDb => ({
        prepare: (sql) => { queries += 1; return target.prepare(sql); }, batch: (statements) => target.batch(statements),
      });
      const cost = async (card: ValidatedNewcomerIntake) => {
        queries = 0;
        await storeNewcomerCard(counted(open()), VARS, { campusId: 1, intentId: crypto.randomUUID(), backend, intake: card });
        return queries;
      };
      const card = intake({ email: 'query.count@example.test', phone: '+12025550177' });
      const costs = [await cost(card), await cost(card)];
      console.info('newcomer card queries', costs);
      for (const n of costs) expect(n).toBeLessThan(45);
    });

    it('share statuses and fields, also rows that carry another campus number', async () => {
      // How a master admin's changes were stored while a second campus was selected.
      await open().prepare("INSERT INTO newcomer_statuses (id, campus_id, key, category, sort, active, is_initial) VALUES (90, 2, 'north_only', 'open', 50, 1, 0)").run();
      await open().prepare("INSERT INTO newcomer_status_i18n (status_id, campus_id, locale, label) VALUES (90, 2, 'en', 'From North'), (90, 2, 'zh', '北')").run();
      await open().prepare("INSERT INTO newcomer_fields (id, campus_id, key, type, required, active, sort, fixed) VALUES (91, 2, 'north_field', 'text', 0, 1, 50, 0)").run();
      await open().prepare("INSERT INTO newcomer_field_i18n (field_id, campus_id, locale, label) VALUES (91, 2, 'en', 'North question'), (91, 2, 'zh', '北')").run();
      for (const db of [main(), north(), open()]) {
        expect((await listNewcomerStaffStatuses(db, backend, staff, 'en')).map((status) => status.label)).toContain('From North');
        expect((await listNewcomerFormDefinition(db, backend, 'en')).fields.map((field) => field.label)).toEqual(['North question']);
      }
      const find = /(?<=-- find-newcomer-settings\s)[^;]+/.exec(guide)![0];
      expect((await open().prepare(find).all<{ kind: string; id: number }>()).results.map((row) => [row.kind, Number(row.id)]))
        .toEqual([['field', 91], ['status', 90]]);
      // One change from any campus switches them off everywhere.
      await updateNewcomerField(main(), superAdmin, {
        id: 91, required: false, active: false, sort: 50, labelEn: 'North question', labelZh: '北', helpEn: null, helpZh: null, options: [],
      });
      await updateNewcomerStatus(main(), superAdmin, { id: 90, sort: 50, active: false, initialStatusId: 1, labelEn: 'From North', labelZh: '北' });
      const configuration = await listNewcomerAdminConfiguration(north(), backend, superAdmin, 'en');
      expect(configuration.fields.find((field) => field.id === 91)?.active).toBe(false);
      expect(configuration.statuses.find((status) => status.id === 90)?.active).toBe(false);
      expect((await listNewcomerFormDefinition(north(), backend, 'en')).fields).toEqual([]);
    });

    it('let only a super administrator change the shared statuses and fields', async () => {
      const status = { key: 'refused', category: 'open' as const, sort: 60, active: true, labelEn: 'No', labelZh: '否' };
      const field = { required: false, active: true, sort: 60, labelEn: 'No', labelZh: '否', helpEn: null, helpZh: null, options: [] };
      for (const user of [null, staff, campusAdmin]) {
        for (const db of [main(), north()]) {
          await expect(createNewcomerStatus(db, user, status)).rejects.toMatchObject({ name: 'NewcomerForbiddenError' });
          await expect(updateNewcomerStatus(db, user, { id: 1, sort: 1, active: true, initialStatusId: 1, labelEn: 'No', labelZh: '否' })).rejects.toMatchObject({ name: 'NewcomerForbiddenError' });
          await expect(createNewcomerField(db, user, { ...field, key: 'refused', type: 'text' })).rejects.toMatchObject({ name: 'NewcomerForbiddenError' });
          await expect(updateNewcomerField(db, user, { ...field, id: 1 })).rejects.toMatchObject({ name: 'NewcomerForbiddenError' });
        }
      }
    });

    it('keep the limits for each contact and address in every campus', async () => {
      const attempt = (db: AppDb) => consumeNewcomerPublicRateLimit(db, {
        backend, secret: 'newcomer-card-rate-limit-secret', email: 'robin.guest@example.test', phone: null,
        cfConnectingIp: '203.0.113.44', now: '2032-01-04 10:00:00',
      });
      const answers: boolean[] = [];
      for (const db of [main(), north(), main(), north(), main(), north()]) answers.push((await attempt(db)).ok);
      expect(answers).toEqual([true, true, true, true, true, false]);
    });
  });
}
