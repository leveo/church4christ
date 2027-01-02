// With "All campuses" selected the database is not scoped to a campus. What is stored for a registration still belongs to the campus of
// its event. Run against D1 (test/regOffice.d1.test.ts) and Postgres (test/pg/regOffice.pg.test.ts), unscoped and scoped.
import { beforeAll, describe, expect, it } from 'vitest';
import upgradeGuide from '../../docs/upgrade.md?raw';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { adminAddPerson, adminCreateRegistration, adminUpdateRegistration } from '../../src/lib/regAdmin';
import { cloneEvent, createFromTemplate, createRegistration, saveAsTemplate, saveEvent, saveEventForm, saveQuestions, waitlistPromotion } from '../../src/lib/regDb';
import { updateRegistrationSelf } from '../../src/lib/regManage';
import { tsAt } from './regOfficeCases';

const CAMPUS = 9;

export function defineRegAllCampusesCases(label: string, getDb: () => AppDb): void {
  describe(`registrations of another campus, with all campuses selected (${label})`, () => {
    beforeAll(async () => { await getDb().prepare(`INSERT INTO campuses (id, slug, name, active) VALUES (${CAMPUS}, 'west', 'West Campus', 1) ON CONFLICT (id) DO NOTHING`).run(); });

    async function westEvent() {
      const db = getDb(); const eventId = await saveEvent(db, { title_en: 'West Dinner', starts_at: tsAt(30 * 24 * 3600_000), active: 1, max_party_size: 6 });
      await db.prepare(`UPDATE reg_event_i18n SET campus_id = ${CAMPUS} WHERE event_id = ?1`).bind(eventId).run();
      await db.prepare(`UPDATE reg_events SET campus_id = ${CAMPUS} WHERE id = ?1`).bind(eventId).run();
      await db.prepare(`INSERT INTO reg_questions (campus_id, event_id, type, required, sort, scope) VALUES (${CAMPUS}, ?1, 'text', 0, 0, 'registration'), (${CAMPUS}, ?1, 'text', 0, 1, 'attendee')`).bind(eventId).run();
      const { results } = await db.prepare('SELECT id FROM reg_questions WHERE event_id = ?1 ORDER BY sort').bind(eventId).all<{ id: number }>();
      return { eventId, once: results[0].id, each: results[1].id };
    }
    /** The campus of each row that belongs to this registration, by table. */
    async function campuses(id: number) {
      const people = 'attendee_id IN (SELECT id FROM reg_attendees WHERE registration_id = ?1)'; const found: Record<string, number[]> = {};
      for (const [table, where] of [['registrations', 'id = ?1'], ['reg_attendees', 'registration_id = ?1'], ['reg_answers', 'registration_id = ?1'], ['reg_attendee_answers', people], ['reg_activity', 'registration_id = ?1']]) {
        found[table] = (await getDb().prepare(`SELECT campus_id FROM ${table} WHERE ${where}`).bind(id).all<{ campus_id: number }>()).results.map((row) => Number(row.campus_id));
      }
      return found;
    }
    const people = async (id: number) => (await getDb().prepare('SELECT id FROM reg_attendees WHERE registration_id = ?1 ORDER BY sort').bind(id).all<{ id: number }>()).results;
    const every = (rows: number) => Array.from({ length: rows }, () => CAMPUS);

    it('gives a free place also to somebody who joins the waitlist just before it is free', async () => {
      const db = getDb(); const eventId = await saveEvent(db, { title_en: 'Full', starts_at: tsAt(30 * 24 * 3600_000), active: 1, capacity: 1, waitlist_enabled: 1 });
      const join = (name: string) => createRegistration(db, { eventId, personId: null, name, email: `${name}@example.com`, status: 'confirmed', amountCents: 0, currency: 'usd', answers: [], submissionKey: crypto.randomUUID() });
      const first = await join('first'); const promotion = await waitlistPromotion(db, eventId); const late = await join('late'); const later = await join('later');
      expect([late.status, later.status]).toEqual(['waitlist', 'waitlist']);
      const results = await db.batch([db.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?1").bind(first.id), ...promotion.statements]);
      expect(promotion.promoted(results)).toEqual([late.id]);
    });

    const FORM = { questions: [
      { key: 'a', type: 'select', labels: { en: 'Size' }, options: [{ key: 's', labels: { en: 'Small' } }, { key: 'l', labels: { en: 'Large' } }] },
      { key: 'b', type: 'text', labels: { en: 'Why large' }, condition: { q: 'a', op: 'eq', value: 'l' } },
    ], tickets: [{ labels: { en: 'Adult' } }] };
    /** The campus of each row of an event form, by table. */
    async function formCampuses(eventId: number) {
      const found: Record<string, number[]> = {};
      for (const [table, where] of [['reg_events', 'id = ?1'], ['reg_event_i18n', 'event_id = ?1'], ['reg_questions', 'event_id = ?1'], ['reg_ticket_types', 'event_id = ?1'],
        ['reg_question_i18n', 'question_id IN (SELECT id FROM reg_questions WHERE event_id = ?1)'], ['reg_ticket_type_i18n', 'ticket_type_id IN (SELECT id FROM reg_ticket_types WHERE event_id = ?1)']]) {
        found[table] = (await getDb().prepare(`SELECT campus_id FROM ${table} WHERE ${where}`).bind(eventId).all<{ campus_id: number }>()).results.map((row) => Number(row.campus_id));
      }
      return found;
    }
    async function westForm() {
      const db = getDb(); const eventId = await saveEvent(db, { title_en: 'West Camp', starts_at: tsAt(30 * 24 * 3600_000), active: 1 });
      await db.prepare(`UPDATE reg_event_i18n SET campus_id = ${CAMPUS} WHERE event_id = ?1`).bind(eventId).run();
      await db.prepare(`UPDATE reg_events SET campus_id = ${CAMPUS} WHERE id = ?1`).bind(eventId).run();
      return eventId;
    }
    const inWest = { reg_events: every(1), reg_event_i18n: every(1), reg_questions: every(2), reg_ticket_types: every(1), reg_question_i18n: every(2), reg_ticket_type_i18n: every(1) };

    for (const [mode, handle] of [['all campuses', getDb], ['the campus', () => scopeDatabase(getDb(), CAMPUS)]] as const) {
      it(`stores the form of an event, its texts and its copies in the campus of the event (${mode})`, async () => {
        const eventId = await westForm();
        expect(await saveEventForm(handle(), eventId, FORM)).toEqual({ ok: true });
        await saveEvent(handle(), { id: eventId, title_en: 'West Camp', title_zh: '西区营会', starts_at: tsAt(30 * 24 * 3600_000), active: 1 });
        expect(await formCampuses(eventId)).toEqual({ ...inWest, reg_event_i18n: every(2) });
        const template = await saveAsTemplate(handle(), eventId);
        for (const copy of [template, await cloneEvent(handle(), eventId), await createFromTemplate(handle(), template)]) expect(await formCampuses(copy)).toEqual({ ...inWest, reg_event_i18n: every(2) });
        await saveQuestions(handle(), eventId, [{ sort: 0, type: 'text', required: 0, label_en: 'Only one' }]);
        expect(await formCampuses(eventId)).toMatchObject({ reg_questions: every(1), reg_question_i18n: every(1) });
      });
    }

    it('keeps a ticket type and the kind of a question that guests stored under the main campus use', async () => {
      const db = getDb(); const eventId = await westForm(); expect(await saveEventForm(scopeDatabase(db, CAMPUS), eventId, FORM)).toEqual({ ok: true });
      const ticket = (await db.prepare('SELECT id FROM reg_ticket_types WHERE event_id = ?1').bind(eventId).first<number>('id'))!; const question = (await db.prepare("SELECT id FROM reg_questions WHERE event_id = ?1 AND type = 'text'").bind(eventId).first<number>('id'))!;
      const { id } = await createRegistration(db, { eventId, personId: null, name: 'Ona', email: 'ona@example.com', status: 'confirmed', amountCents: 0, currency: 'usd', answers: [[question, 'Yes']], attendees: [{ name: 'Ona', ticketTypeId: ticket }], submissionKey: crypto.randomUUID() });
      for (const table of ['reg_answers', 'reg_attendees']) await db.prepare(`UPDATE ${table} SET campus_id = 1 WHERE registration_id = ?1`).bind(id).run();
      await db.prepare('UPDATE registrations SET campus_id = 1 WHERE id = ?1').bind(id).run();
      for (const handle of [db, scopeDatabase(db, CAMPUS)]) {
        expect(await saveEventForm(handle, eventId, { tickets: [{ labels: { en: 'New' } }] })).toEqual({ ok: false, errors: [{ path: 'tickets', code: 'delete_in_use' }] });
        expect(await saveEventForm(handle, eventId, { questions: [{ id: question, type: 'text', scope: 'attendee', labels: { en: 'Why' } }] })).toMatchObject({ ok: false, errors: [{ code: 'scope_in_use' }] });
      }
    });

    it('corrects earlier event forms with the statements of the upgrade notes, and a second run changes nothing', async () => {
      const db = getDb(); const eventId = await westForm(); const other = await westForm();
      for (const id of [eventId, other]) expect(await saveEventForm(scopeDatabase(db, CAMPUS), id, FORM)).toEqual({ ok: true });
      // As it was stored before: one question of two and its text, the ticket type and its text, and a translation, under the main campus.
      const misplace = async () => {
        await db.prepare("UPDATE reg_questions SET campus_id = 1 WHERE event_id = ?1 AND sort = 1").bind(eventId).run();
        await db.prepare('UPDATE reg_question_i18n SET campus_id = 1 WHERE question_id IN (SELECT id FROM reg_questions WHERE event_id = ?1 AND sort = 1)').bind(eventId).run();
        await db.prepare('UPDATE reg_ticket_types SET campus_id = 1 WHERE event_id = ?1').bind(eventId).run();
        await db.prepare('UPDATE reg_ticket_type_i18n SET campus_id = 1 WHERE ticket_type_id IN (SELECT id FROM reg_ticket_types WHERE event_id = ?1)').bind(eventId).run();
        await db.prepare('UPDATE reg_event_i18n SET campus_id = 1 WHERE event_id = ?1').bind(eventId).run();
      };
      await misplace();
      const guide = (name: string) => new RegExp(`-- ${name}\\s+([\\s\\S]*?)\`\`\``).exec(upgradeGuide)![1].split(';').map((part) => part.trim()).filter(Boolean);
      const check = async () => Object.fromEntries(Object.entries((await db.prepare(guide('check-event-form-campus')[0]).first<Record<string, unknown>>())!).map(([name, count]) => [name, Number(count)]));
      const listed = async () => (await db.prepare(guide('list-event-forms-to-check')[0]).all<{ event_id: number }>()).results.map((row) => Number(row.event_id));
      const tables = ['reg_events', 'reg_event_i18n', 'reg_questions', 'reg_question_i18n', 'reg_ticket_types', 'reg_ticket_type_i18n'];
      const stored = () => Promise.all(tables.map(async (table) => (await db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).results));
      const counts = await check(); for (const [name, count] of Object.entries(counts)) expect(count, name).toBeGreaterThan(0);
      expect(await listed()).toContain(eventId); expect(await listed()).not.toContain(other);
      const correction = guide('correct-event-form-campus'); expect(correction).toHaveLength(5);
      const run = async () => { for (const statement of correction) await db.prepare(statement).run(); };
      await run();
      expect(await formCampuses(eventId)).toEqual(inWest); expect(Object.values(await check())).toEqual([0, 0, 0, 0, 0]); expect(await listed()).toEqual([]);
      const corrected = await stored(); await run(); expect(await stored()).toEqual(corrected);
      // A question that the campus added again in the meantime stays, next to the one that was hidden.
      await misplace();
      await db.prepare(`INSERT INTO reg_questions (campus_id, event_id, type, required, sort, scope) VALUES (${CAMPUS}, ?1, 'text', 0, 1, 'registration')`).bind(eventId).run();
      await run(); expect((await formCampuses(eventId)).reg_questions).toEqual(every(3)); expect(Object.values(await check())).toEqual([0, 0, 0, 0, 0]);
    });

    for (const [mode, handle] of [['all campuses', getDb], ['the campus', () => scopeDatabase(getDb(), CAMPUS)]] as const) {
      it(`stores what staff add and change in the campus of the event (${mode})`, async () => {
        const { eventId, once, each } = await westEvent();
        const made = await adminCreateRegistration(handle(), { eventId, contact: { name: 'Will West', email: 'will@example.com' }, attendees: [{ name: '', answers: { [String(each)]: 'M' } }, { name: 'Guest', answers: { [String(each)]: 'S' } }], answers: { [String(once)]: 'Nuts' } }, { actor: null });
        if (!made.ok) throw new Error(made.code);
        expect(await campuses(made.registrationId)).toEqual({ registrations: every(1), reg_attendees: every(2), reg_answers: every(1), reg_attendee_answers: every(2), reg_activity: every(1) });
        const [first] = await people(made.registrationId);
        expect(await adminUpdateRegistration(handle(), made.registrationId, { version: 1, answers: { [String(once)]: 'Milk' }, attendees: [{ id: first.id, answers: { [String(each)]: 'L' } }] }, { actor: null })).toMatchObject({ ok: true });
        expect(await adminAddPerson(handle(), made.registrationId, { version: 2, name: 'One More' }, { actor: null })).toMatchObject({ ok: true });
        expect(await campuses(made.registrationId)).toEqual({ registrations: every(1), reg_attendees: every(3), reg_answers: every(1), reg_attendee_answers: every(2), reg_activity: every(3) });
      });

      it(`stores a registration of the public form, and the answers the person changes, in the campus of the event (${mode})`, async () => {
        const { eventId, once, each } = await westEvent();
        const { id } = await createRegistration(handle(), { eventId, personId: null, name: 'Wim', email: 'wim@example.com', status: 'confirmed', amountCents: 0, currency: 'usd', answers: [[once, 'Nuts']], attendees: [{ name: 'Wim', answers: [[each, 'M']] }], submissionKey: crypto.randomUUID() });
        expect(await campuses(id)).toMatchObject({ registrations: every(1), reg_attendees: every(1), reg_answers: every(1), reg_attendee_answers: every(1) });
        expect(await updateRegistrationSelf(handle(), id, { answers: { [String(once)]: 'Milk' }, attendees: [{ id: (await people(id))[0].id, answers: { [String(each)]: 'L' } }] })).toEqual({ ok: true });
        expect(await campuses(id)).toMatchObject({ reg_answers: every(1), reg_attendee_answers: every(1) });
      });
    }
  });
}
