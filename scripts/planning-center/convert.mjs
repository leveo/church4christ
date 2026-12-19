// Turns verified Planning Center records into canonical People import files.
// Pure: no clock, no file system, no output. The same records always give the same bytes.
import { ConversionError, compareIds } from './pages.mjs';

/**
 * Deliberately short. Any other value is the church's own wording, so its cell stays blank (the
 * importer then uses "visitor") and it is listed in the report until the operator maps it.
 */
export const DEFAULT_MEMBERSHIP_MAP = Object.freeze({
  member: 'member',
  regular: 'regular',
  attender: 'regular',
  'regular attender': 'regular',
  'regular attendee': 'regular',
  visitor: 'visitor',
  inactive: 'inactive',
});

/** `--campus` value for people whose record names no primary campus. */
export const NO_CAMPUS = 'none';

const VALIDATOR_REASONS = {
  too_long: 'value_too_long',
  cell_too_long: 'value_too_long',
  file_too_large: 'value_too_long',
  invalid_email: 'email_invalid',
  invalid_date: 'birthday_invalid',
  future_date: 'birthday_in_future',
};

const ENCODER = new TextEncoder();
const bytesOf = (text) => ENCODER.encode(text).byteLength;

/** One line of NFC text. Control characters would break the CSV or the identity checks. */
const clean = (value) => (value ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().normalize('NFC');
const membershipKey = (value) => clean(value).toLowerCase();
const quote = (value) => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
const FORMULA = /^[=+\-@]/;
/** Same protection as csvCell in src/lib/csv.ts: a crafted name must not run when a person opens the file. */
const neutral = (value) => (FORMULA.test(value) ? `'${value}` : value);
/** For the upload files, as reversibleCsvCell: the import drops one apostrophe, so text that has its own gets one more. */
const importCell = (value) => (/^'+[=+\-@]/.test(value) ? `'${value}` : neutral(value));
const sorted = (counts) => Object.fromEntries(Object.entries(counts).sort(([left], [right]) => (left < right ? -1 : 1)));

function ageOn(birthday, day) {
  const years = Number(day.slice(0, 4)) - Number(birthday.slice(0, 4));
  return day.slice(5) < birthday.slice(5) ? years - 1 : years;
}

/** Put an operator's `{ "Planning Center value": "member" }` object on top of the defaults. */
export function membershipMap(overrides, statuses) {
  const map = new Map(Object.entries(DEFAULT_MEMBERSHIP_MAP));
  if (overrides === undefined) return map;
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new ConversionError('The membership map must be one JSON object of text values.');
  }
  const own = new Map();
  for (const [source, target] of Object.entries(overrides)) {
    const key = membershipKey(source);
    if (key === '' || !statuses.includes(target)) {
      throw new ConversionError(`Every membership map entry needs a source value and one of: ${statuses.join(', ')}.`);
    }
    if (own.has(key) && own.get(key) !== target) {
      throw new ConversionError('The membership map gives one source value two different results.');
    }
    own.set(key, target);
    map.set(key, target);
  }
  return map;
}

function exportDate(source, isValidDateStr) {
  let latest = '';
  for (const person of source.people) {
    for (const stamp of [person.createdAt, person.updatedAt]) {
      const day = stamp?.slice(0, 10) ?? '';
      if (day > latest && isValidDateStr(day)) latest = day;
    }
  }
  if (latest === '') {
    throw new ConversionError('No export date is available. Request updated_at in output_fields, or pass --as-of YYYY-MM-DD.');
  }
  return latest;
}

/**
 * @param {ReturnType<typeof import('./pages.mjs').readExport>} source
 * @param {any} contract The application's import rules, from contract.mjs.
 * @param {{ membership?: Map<string, string>, existingEmails?: Set<string>, maxRows?: number, asOf?: string, campuses?: string[] }} [options]
 */
export function convertExport(source, contract, options = {}) {
  const { PEOPLE_IMPORT_HEADERS: HEADERS, PEOPLE_IMPORT_LIMITS: LIMITS, parsePeopleImport, normalizeEmail, isValidDateStr } = contract;
  const membership = options.membership ?? membershipMap(undefined, contract.MEMBERSHIP_STATUSES);
  const existingEmails = options.existingEmails ?? new Set();
  const maxRows = options.maxRows ?? LIMITS.maxDataRows;
  const asOf = options.asOf ?? exportDate(source, isValidDateStr);

  const campuses = options.campuses?.length ? new Set(options.campuses) : null;
  const campusOf = (person) => person.campus?.id ?? NO_CAMPUS;
  const campusNames = new Map();
  const campusCounts = new Map();
  for (const person of source.people) {
    const id = campusOf(person);
    campusCounts.set(id, (campusCounts.get(id) ?? 0) + 1);
    if (person.campus?.name) campusNames.set(id, clean(person.campus.name));
  }
  if (campuses) {
    if (source.people.some((person) => person.campus === undefined)) {
      throw new ConversionError('The saved people pages do not say which campus people belong to, so --campus cannot be used.');
    }
    for (const id of campuses) {
      if (id !== NO_CAMPUS && !campusCounts.has(id)) throw new ConversionError(`No saved person has the primary campus ${id}.`);
    }
  }

  const HEADER_LINE = `${HEADERS.join(',')}\r\n`;
  const serialize = (row) => `${HEADERS.map((header) => quote(row[header] ?? '')).join(',')}\r\n`;

  const notices = {};
  const notice = (code) => { notices[code] = (notices[code] ?? 0) + 1; };
  const skipped = [];
  const skip = (type, id, name, householdId, { reason, detail = '' }) => {
    skipped.push({ type, id, name: clean(name), householdId, reason, detail });
  };
  const textCell = (value) => importCell(clean(value));

  /** Ask the application's validator about one row; null when it accepts the row. */
  const problem = (row) => {
    const result = parsePeopleImport(ENCODER.encode(HEADER_LINE + serialize(row)), { today: asOf });
    const first = result.errors[0];
    return first ? { reason: VALIDATOR_REASONS[first.code] ?? 'rejected_by_import_rules', detail: first.field ?? '' } : null;
  };
  /** Check cells that cannot stand alone in a file, using a placeholder adult. */
  const probe = (cells) => problem({ record_type: 'person', display_name: 'x', email: 'x@example.com', ...cells });

  const displayName = (person) => [person.firstName, person.lastName].map(clean).filter(Boolean).join(' ') || clean(person.nickname);

  const isChild = (person) => {
    const birthday = clean(person.birthdate);
    const minor = isValidDateStr(birthday) ? ageOn(birthday, asOf) < 18 : null;
    if (person.child === null) {
      notice('child_flag_blank');
      return minor === true;
    }
    if (person.child && minor === false) notice('marked_child_but_18_or_older');
    if (!person.child && minor === true) notice('marked_adult_but_under_18');
    return person.child;
  };

  const householdsOf = new Map();
  for (const household of source.households) {
    for (const member of household.members) {
      const list = householdsOf.get(member.id);
      if (list) list.push(household);
      else householdsOf.set(member.id, [household]);
    }
  }
  const primaryContacts = new Set(source.households.map((household) => household.primaryContactId));

  // 1. Adults: decide on each record alone.
  const children = [];
  const candidates = [];
  const existingPeople = new Set();
  const readAdult = (person, name) => {
    if (name === '') return { reason: 'name_missing' };
    if (person.email === null || clean(person.email.address) === '') return { reason: 'email_missing' };
    // The commit step stores addresses through normalizeEmail, which is stricter than the file check.
    // Nothing else decides: the import accepts "+name@..." and drops the apostrophe importCell adds.
    const email = normalizeEmail(person.email.address);
    if (email === null) return { reason: 'email_invalid', detail: 'email' };
    if (existingEmails.has(email)) {
      existingPeople.add(person.id);
      return { reason: 'already_in_church4christ' };
    }
    const phone = clean(person.phone);
    const address = person.address ? [
      person.address.street1,
      person.address.street2,
      person.address.city,
      [person.address.state, person.address.zip].map(clean).filter(Boolean).join(' '),
      person.address.country,
    ].map(clean).filter(Boolean).join(', ') : '';
    const row = {
      record_type: 'person',
      display_name: textCell(name),
      email: importCell(email),
      first_name: textCell(person.firstName),
      last_name: textCell(person.lastName),
      // A "+1 ..." number is not a formula. The import accepts it with or without an apostrophe.
      phone: /^\+[\d\s().-]+$/.test(phone) ? phone : importCell(phone),
      membership_status: membership.get(membershipKey(person.membership)) ?? '',
      birthday: clean(person.birthdate),
      address: textCell(address),
      active: String(person.status === 'active'),
    };
    const rejected = problem(row);
    if (rejected) return rejected;
    candidates.push({ person, name, email, row });
    return null;
  };
  for (const person of source.people) {
    if (isChild(person)) {
      children.push(person);
      continue;
    }
    const name = displayName(person);
    const rejected = readAdult(person, name);
    if (rejected) skip('person', person.id, name, '', rejected);
  }

  // 2. One record per email: active first, then a household's primary contact, then the lowest id.
  const rank = ({ person }) => (person.status === 'active' ? 0 : 2) + (primaryContacts.has(person.id) ? 0 : 1);
  const byEmail = new Map();
  for (const adult of candidates) {
    const current = byEmail.get(adult.email);
    if (!current || rank(adult) < rank(current)) byEmail.set(adult.email, adult);
  }
  const adults = candidates.filter((adult) => {
    if (byEmail.get(adult.email) === adult) return true;
    skip('person', adult.person.id, adult.name, '', { reason: 'duplicate_email', detail: 'email' });
    return false;
  });

  // 3. Households. `blocked` holds the reason a household cannot be created.
  const blocked = new Map();
  const groups = new Map();
  for (const household of source.households) {
    const name = textCell(household.name);
    groups.set(household.id, { household, name, adults: [], children: [], childNames: new Set() });
    if (household.members.length === 0) blocked.set(household.id, { reason: 'household_empty' });
    else if (name === '') blocked.set(household.id, { reason: 'household_name_missing' });
    else if (household.members.some((member) => existingPeople.has(member.id))) {
      blocked.set(household.id, { reason: 'household_member_already_exists' });
    } else {
      const rejected = probe({ household_key: 'check', household_name: name, household_role: 'adult', household_primary: 'true' });
      if (rejected) blocked.set(household.id, rejected);
    }
  }

  // Church4Christ allows one household per person: the one they are primary contact of, else
  // the one with the lowest id that can be created.
  const usable = (id) => (householdsOf.get(id) ?? []).filter((household) => !blocked.has(household.id));
  for (const adult of adults) {
    const choices = usable(adult.person.id);
    const chosen = choices.find((household) => household.primaryContactId === adult.person.id) ?? choices[0];
    if (chosen) groups.get(chosen.id).adults.push(adult);
  }
  for (const [id, group] of groups) {
    if (!blocked.has(id) && group.adults.length === 0) blocked.set(id, { reason: 'household_without_eligible_adult' });
  }

  // 4. Children become name-only dependents; they never receive an account.
  const placeChild = (child, name) => {
    const all = householdsOf.get(child.id) ?? [];
    if (name === '') return { reason: 'name_missing' };
    if (all.length === 0) return { reason: 'child_without_household' };
    const chosen = usable(child.id)[0];
    if (!chosen) return blocked.get(all[0].id);
    const cell = textCell(name);
    const rejected = probe({ display_name: cell });
    if (rejected) return rejected;
    const group = groups.get(chosen.id);
    if (group.childNames.has(cell.toLowerCase())) return { reason: 'duplicate_child_name', detail: 'display_name' };
    group.childNames.add(cell.toLowerCase());
    group.children.push({ person: child, name, cell });
    return null;
  };
  for (const child of children) {
    const name = displayName(child);
    const rejected = placeChild(child, name);
    if (rejected) skip('person', child.id, name, householdsOf.get(child.id)?.[0].id ?? '', rejected);
  }

  // A household is created in one campus, so it is never split: its primary contact decides, else the
  // first adult, then the first child, who has a campus. This uses the Planning Center records of all
  // members, so every --campus run of one export gives a household the same answer.
  const personById = new Map(source.people.map((person) => [person.id, person]));
  const childIds = new Set(children.map((child) => child.id));
  const householdCampus = (household) => {
    const members = household.members.map(({ id }) => personById.get(id)).filter((person) => person?.campus);
    return campusOf(members.find((person) => person.id === household.primaryContactId)
      ?? members.find((person) => !childIds.has(person.id)) ?? members[0] ?? {});
  };
  const wanted = (campus) => campuses === null || campuses.has(campus);
  const otherCampuses = { people: 0, dependents: 0, households: 0 };

  // 5. Build household rows, primary contact first, then everyone who has no household.
  const units = [];
  const people = [];
  const dependents = [];
  const assigned = new Map();
  const elsewhere = new Set();
  for (const [id, group] of groups) {
    if (blocked.has(id)) continue;
    const primary = group.adults.find(({ person }) => person.id === group.household.primaryContactId)
      ?? group.adults.find(({ person }) => person.status === 'active')
      ?? group.adults[0];
    const cells = { household_key: `pc-${id}`, household_name: group.name };
    const lines = [
      ...[primary, ...group.adults.filter((adult) => adult !== primary)].map((adult) => serialize({
        ...adult.row, ...cells, household_role: 'adult', household_primary: String(adult === primary),
      })),
      ...group.children.map((child) => serialize({
        record_type: 'dependent', display_name: child.cell, ...cells, household_role: 'child', household_primary: 'false',
      })),
    ];
    const bytes = lines.reduce((total, line) => total + bytesOf(line), 0);
    if (lines.length > LIMITS.maxDataRows || bytes + bytesOf(HEADER_LINE) > LIMITS.maxBytes) {
      blocked.set(id, { reason: 'household_too_large' });
      for (const child of group.children) skip('person', child.person.id, child.name, id, { reason: 'household_too_large' });
      continue;
    }
    for (const member of [...group.adults, ...group.children]) assigned.set(member.person.id, id);
    const campus = householdCampus(group.household);
    if (!wanted(campus)) {
      otherCampuses.people += group.adults.length;
      otherCampuses.dependents += group.children.length;
      otherCampuses.households += 1;
      elsewhere.add(id);
      continue;
    }
    if (primary.person.id !== group.household.primaryContactId) notice('primary_contact_replaced');
    if (campuses) {
      for (const { person } of [...group.adults, ...group.children]) {
        if (person.campus && person.campus.id !== campus) notice('household_campus_used');
      }
    }
    people.push(...group.adults);
    dependents.push(...group.children);
    units.push({ lines, bytes, households: 1, people: group.adults.length, dependents: group.children.length });
  }
  for (const adult of adults) {
    if (assigned.has(adult.person.id)) continue;
    if (!wanted(campusOf(adult.person))) {
      otherCampuses.people += 1;
      continue;
    }
    const line = serialize(adult.row);
    people.push(adult);
    units.push({ lines: [line], bytes: bytesOf(line), households: 0, people: 1, dependents: 0 });
  }

  // 6. Record every household, and every household link, that the files do not carry.
  const known = new Set(source.people.map((person) => person.id));
  const imported = new Map([...people, ...dependents].map((member) => [member.person.id, member.name]));
  for (const household of source.households) {
    const block = blocked.get(household.id);
    if (block) skip('household', household.id, household.name, household.id, block);
    for (const member of household.members) {
      if (!known.has(member.id)) {
        skip('household_link', member.id, member.name, household.id, { reason: 'person_not_in_export' });
      } else if (imported.has(member.id) && assigned.get(member.id) !== household.id) {
        const reason = block ? 'household_not_imported' : 'additional_household';
        skip('household_link', member.id, imported.get(member.id), household.id, { reason });
      }
    }
  }

  // 7. Count membership wording and the details the canonical format cannot hold.
  const mapped = {};
  const unmapped = new Map();
  let blank = 0;
  for (const { person } of people) {
    const value = clean(person.membership);
    const status = membership.get(membershipKey(value));
    if (value === '') blank += 1;
    else if (status) mapped[status] = (mapped[status] ?? 0) + 1;
    else unmapped.set(value, (unmapped.get(value) ?? 0) + 1);
    if (clean(person.nickname) !== '') notice('nickname_not_carried');
    if (person.extraContacts) notice('additional_contact_details_not_carried');
    if (person.email.blocked) notice('email_blocked_in_planning_center');
  }
  for (const { person } of dependents) {
    if (person.email || person.phone || person.address || person.birthdate) notice('child_details_not_carried');
  }
  if (!campuses && [...campusCounts.keys()].filter((id) => id !== NO_CAMPUS).length > 1) {
    for (const { person } of [...people, ...dependents]) if (person.campus) notice('campus_not_carried');
  }
  if (source.households.length === 0) notice('no_households_read');
  if (source.changed) notice('directory_changed_during_export');
  if (source.repeatedPages > 0) notices.repeated_pages_ignored = source.repeatedPages;

  // 8. Fill files in order. A household is one unit, so it is never split.
  const parts = [];
  for (const unit of units) {
    let part = parts.at(-1);
    if (!part
      || part.rows + unit.lines.length > maxRows
      || part.households + unit.households > LIMITS.maxHouseholds
      || part.bytes + unit.bytes > LIMITS.maxBytes) {
      part = { lines: [HEADER_LINE], rows: 0, people: 0, dependents: 0, households: 0, bytes: bytesOf(HEADER_LINE) };
      parts.push(part);
    }
    part.lines.push(...unit.lines);
    part.rows += unit.lines.length;
    part.people += unit.people;
    part.dependents += unit.dependents;
    part.households += unit.households;
    part.bytes += unit.bytes;
  }
  const width = Math.max(3, String(parts.length).length);
  const files = parts.map(({ lines, ...counts }, index) => {
    const text = lines.join('');
    // Last gate: the application's own validator must accept the finished file.
    const result = parsePeopleImport(ENCODER.encode(text), { today: asOf });
    if (result.model === null || result.errors.length > 0 || result.model.summary.dataRows !== counts.rows) {
      throw new ConversionError('Internal error: a generated file does not pass the import rules. Please report this.');
    }
    return { name: `people-${String(index + 1).padStart(width, '0')}.csv`, text, ...counts, warnings: result.warnings.length };
  });

  const typeOrder = ['person', 'household', 'household_link'];
  skipped.sort((left, right) => typeOrder.indexOf(left.type) - typeOrder.indexOf(right.type)
    || compareIds(left.id, right.id) || compareIds(left.householdId, right.householdId));
  const reasonCounts = (type) => {
    const counts = {};
    for (const { type: own, reason } of skipped) if (own === type) counts[reason] = (counts[reason] ?? 0) + 1;
    return sorted(counts);
  };
  const skippedPeople = skipped.filter((record) => record.type === 'person').length;
  if (people.length + dependents.length + skippedPeople + otherCampuses.people + otherCampuses.dependents !== source.people.length) {
    throw new ConversionError('Internal error: the record counts do not add up. Please report this.');
  }

  const skippedCsv = [
    ['record_type', 'planning_center_id', 'name', 'planning_center_household_id', 'reason', 'field'],
    ...skipped.map((record) => [record.type, record.id, neutral(record.name), record.householdId, record.reason, record.detail]),
  ].map((cells) => `${cells.map(quote).join(',')}\r\n`).join('');

  const activePeople = source.people.filter((person) => person.status === 'active').length;
  const report = {
    version: 1,
    as_of: asOf,
    read: {
      people_pages: source.peoplePages,
      household_pages: source.householdPages,
      people: source.people.length,
      active_people: activePeople,
      inactive_people: source.people.length - activePeople,
      households: source.households.length,
    },
    ready: {
      files: files.length,
      people: people.length,
      people_without_household: people.length - people.filter((adult) => assigned.has(adult.person.id)).length,
      dependents: dependents.length,
      households: source.households.length - blocked.size - elsewhere.size,
    },
    campuses: {
      selected: campuses ? [...campuses].sort() : null,
      left_out: otherCampuses,
      read: [...campusCounts].sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([id, count]) => ({ id, name: campusNames.get(id) ?? null, people: count })),
    },
    skipped: {
      people: reasonCounts('person'),
      households: reasonCounts('household'),
      household_links: reasonCounts('household_link'),
    },
    membership: {
      mapped: sorted(mapped),
      blank,
      unmapped: [...unmapped].sort(([left], [right]) => (left < right ? -1 : 1)).map(([value, count]) => ({ value, count })),
    },
    notices: sorted(notices),
    files: files.map(({ text: _text, ...counts }) => counts),
  };
  return { files, skippedCsv, report };
}
