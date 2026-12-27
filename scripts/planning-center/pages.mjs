// Reads saved Planning Center MCP responses (`people_search`, `people_households`) into plain
// records. Every check here stops the run: a shape this file does not recognise means the
// server changed or a response was not saved whole, and guessing would corrupt the import.
// Messages name the file and the position, never a value, because values are personal data.

export class ConversionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ConversionError';
  }
}

/** @param {string} message @returns {never} */
const fail = (message) => { throw new ConversionError(message); };
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/** Planning Center ids are decimal strings; compare them as numbers without losing precision. */
export function compareIds(left, right) {
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

function readId(value, where) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) fail(`${where}: the record id is not a decimal string.`);
  return value;
}

function parseJson(text, name) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // The engine's own message quotes the document, so it must not be repeated.
    return fail(`${name}: the file is not valid JSON. Save the complete tool response again.`);
  }
}

/** Accept the response itself, or the MCP envelope some clients save around it. */
function unwrap(value, name) {
  if (isRecord(value) && isRecord(value.structuredContent)) return value.structuredContent;
  const blocks = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.content) ? value.content : null;
  if (blocks === null) return value;
  if (blocks.length !== 1 || !isRecord(blocks[0]) || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string') {
    fail(`${name}: this is not a Planning Center response (expected one JSON object with "data").`);
  }
  return parseJson(blocks[0].text, name);
}

function attribute(attributes, key, where, { optional = false } = {}) {
  if (!Object.hasOwn(attributes, key)) {
    if (optional) return null;
    fail(`${where}: attribute "${key}" is missing. Request it in output_fields and save the page again.`);
  }
  const value = attributes[key];
  if (value !== null && typeof value !== 'string') fail(`${where}: attribute "${key}" is not text.`);
  return value;
}

function linkedIds(record, key, type, where) {
  const relationship = isRecord(record.relationships) ? record.relationships[key] : undefined;
  if (!isRecord(relationship) || !Array.isArray(relationship.data)) {
    fail(`${where}: relationship "${key}" is missing. Request it in include and save the page again.`);
  }
  return relationship.data.map((link) => {
    if (!isRecord(link) || link.type !== type) fail(`${where}: relationship "${key}" does not point to ${type} records.`);
    return readId(link.id, where);
  });
}

/** The primary contact detail, else the first one listed. */
function preferred(record, key, type, included, where) {
  const details = linkedIds(record, key, type, where).map((id) => (
    included.get(`${type}:${id}`) ?? fail(`${where}: a linked ${type} record is missing from "included".`)
  ));
  return { value: details.find((detail) => detail.primary === true) ?? details[0] ?? null, count: details.length };
}

function readPhone(phone, where) {
  // `international` keeps the country code and is still readable.
  const value = ['international', 'e164', 'national', 'number']
    .map((key) => attribute(phone, key, where, { optional: true }))
    .find((candidate) => candidate !== null && candidate.trim() !== '');
  return value ?? fail(`${where}: none of the known number fields has a value.`);
}

/**
 * The server links the primary campus to every person, as `PrimaryCampus`, and as `Campus` with a
 * name once it is requested in include. `undefined` means the response does not say.
 */
function readCampus(record, included, where) {
  const relationship = isRecord(record.relationships) ? record.relationships.primary_campus : undefined;
  if (relationship === undefined) return undefined;
  if (!isRecord(relationship) || relationship.data === undefined) fail(`${where}: relationship "primary_campus" has an unknown shape.`);
  const link = relationship.data;
  if (link === null) return null;
  if (!isRecord(link) || (link.type !== 'Campus' && link.type !== 'PrimaryCampus')) {
    fail(`${where}: relationship "primary_campus" does not point to a campus.`);
  }
  const name = included.get(`${link.type}:${link.id}`)?.name;
  return { id: readId(link.id, where), name: typeof name === 'string' ? name : null };
}

function readPerson(record, included, where) {
  const { attributes } = record;
  if (!Object.hasOwn(attributes, 'child')) {
    fail(`${where}: attribute "child" is missing. Request it in output_fields and save the page again.`);
  }
  if (attributes.child !== null && typeof attributes.child !== 'boolean') fail(`${where}: attribute "child" is not true or false.`);
  const status = attribute(attributes, 'status', where);
  if (status !== 'active' && status !== 'inactive') fail(`${where}: attribute "status" is neither active nor inactive.`);
  const email = preferred(record, 'emails', 'Email', included, where);
  const phone = preferred(record, 'phone_numbers', 'PhoneNumber', included, where);
  const address = preferred(record, 'addresses', 'Address', included, where);
  return {
    id: readId(record.id, where),
    firstName: attribute(attributes, 'first_name', where),
    lastName: attribute(attributes, 'last_name', where),
    nickname: attribute(attributes, 'nickname', where, { optional: true }),
    birthdate: attribute(attributes, 'birthdate', where),
    membership: attribute(attributes, 'membership', where),
    status,
    child: attributes.child,
    campus: readCampus(record, included, where),
    createdAt: attribute(attributes, 'created_at', where, { optional: true }),
    updatedAt: attribute(attributes, 'updated_at', where, { optional: true }),
    email: email.value && {
      address: attribute(email.value, 'address', `${where}, email`),
      blocked: email.value.blocked === true,
    },
    phone: phone.value && readPhone(phone.value, `${where}, phone number`),
    address: address.value && {
      street1: attribute(address.value, 'street_line_1', `${where}, address`),
      street2: attribute(address.value, 'street_line_2', `${where}, address`, { optional: true }),
      city: attribute(address.value, 'city', `${where}, address`),
      state: attribute(address.value, 'state', `${where}, address`),
      zip: attribute(address.value, 'zip', `${where}, address`),
      country: attribute(address.value, 'country_name', `${where}, address`, { optional: true }),
    },
    extraContacts: email.count > 1 || phone.count > 1 || address.count > 1,
  };
}

function readHousehold(record, included, where) {
  const { attributes } = record;
  const primary = attribute(attributes, 'primary_contact_id', where);
  return {
    id: readId(record.id, where),
    name: attribute(attributes, 'name', where),
    primaryContactId: primary === null ? null : readId(primary, where),
    updatedAt: attribute(attributes, 'updated_at', where, { optional: true }),
    members: [...new Set(linkedIds(record, 'people', 'Person', where))].sort(compareIds).map((id) => {
      const name = included.get(`Person:${id}`)?.name;
      return { id, name: typeof name === 'string' ? name : null };
    }),
  };
}

function readPage({ name, text }) {
  const body = unwrap(parseJson(text, name), name);
  if (!isRecord(body)) fail(`${name}: this is not a Planning Center response (expected one JSON object with "data").`);
  if (!Array.isArray(body.data)) fail(`${name}: "data" is missing or is not a list.`);
  if (!isRecord(body.meta) || !isCount(body.meta.total_count)) fail(`${name}: "meta.total_count" is missing, so completeness cannot be checked.`);
  if (typeof body.has_more !== 'boolean') fail(`${name}: "has_more" is missing, so completeness cannot be checked.`);
  if (Object.hasOwn(body.meta, 'count') && body.meta.count !== body.data.length) {
    fail(`${name}: the response's own record count does not match the ${body.data.length} records present. Save the complete response again.`);
  }
  if (body.included !== undefined && !Array.isArray(body.included)) fail(`${name}: "included" is not a list.`);

  const included = new Map();
  for (const [index, item] of (body.included ?? []).entries()) {
    if (!isRecord(item) || typeof item.type !== 'string' || typeof item.id !== 'string' || !isRecord(item.attributes)) {
      fail(`${name}: included record ${index + 1} has an unknown shape.`);
    }
    included.set(`${item.type}:${item.id}`, item.attributes);
  }

  let kind = null;
  const records = body.data.map((item, index) => {
    const where = `${name}: record ${index + 1}`;
    if (!isRecord(item) || !isRecord(item.attributes)) fail(`${where} has an unknown shape.`);
    if (item.type !== 'Person' && item.type !== 'Household') fail(`${where} is neither a Person nor a Household.`);
    kind ??= item.type;
    if (item.type !== kind) fail(`${where}: one page mixes people and households.`);
    return kind === 'Person' ? readPerson(item, included, where) : readHousehold(item, included, where);
  });
  return { kind, records, total: body.meta.total_count, final: !body.has_more };
}

/** Drop pages that were saved twice. */
function distinctPages(pages) {
  const seen = new Map();
  for (const page of pages) seen.set(JSON.stringify(page), page);
  return [...seen.values()];
}

/** Planning Center can return a record on two pages when the directory changes during paging. */
function mergeRecords(pages, label) {
  const byId = new Map();
  for (const record of pages.flatMap((page) => page.records)) {
    const existing = byId.get(record.id);
    if (!existing || JSON.stringify(existing) === JSON.stringify(record)) {
      byId.set(record.id, record);
      continue;
    }
    if (!existing.updatedAt || !record.updatedAt || existing.updatedAt === record.updatedAt) {
      fail(`${label}: the same record appears twice with different content. Export into an empty directory again.`);
    }
    if (record.updatedAt > existing.updatedAt) byId.set(record.id, record);
  }
  return [...byId.values()].sort((left, right) => compareIds(left.id, right.id));
}

/** People may be saved as one run, or as one active run and one inactive run. */
function splitByStatus(pages) {
  const has = (page, status) => page.records.some((record) => record.status === status);
  const active = pages.filter((page) => has(page, 'active'));
  const inactive = pages.filter((page) => has(page, 'inactive'));
  const mixed = active.length + inactive.length > pages.length;
  if (mixed || active.length === 0 || inactive.length === 0) return [{ label: 'people', pages }];
  const activeTotals = new Set(active.map((page) => page.total));
  const separate = pages.filter((page) => page.final).length > 1
    || inactive.every((page) => !activeTotals.has(page.total));
  return separate
    ? [{ label: 'active people', pages: active }, { label: 'inactive people', pages: inactive }]
    : [{ label: 'people', pages }];
}

/** Stops on a missing page. Returns true when the totals moved while pages were being saved. */
function checkComplete({ label, pages }, emptyFinals) {
  let finals = pages.filter((page) => page.final).length;
  if (finals === 0) {
    // A run whose size is an exact multiple of the page size can end with an empty page.
    const index = emptyFinals.findIndex((page) => pages.some((other) => other.total === page.total));
    if (index >= 0) {
      emptyFinals.splice(index, 1);
      finals = 1;
    }
  }
  if (finals === 0) fail(`${label}: the last page is missing (no saved page has "has_more": false).`);
  if (finals > 1) fail(`${label}: more than one last page is present. Keep one complete export per input directory.`);
  const totals = new Set(pages.map((page) => page.total));
  const expected = Math.max(...totals);
  const present = new Set(pages.flatMap((page) => page.records.map((record) => record.id))).size;
  if (present < expected || (totals.size === 1 && present !== expected)) {
    fail(`${label}: Planning Center reported ${expected} records but ${present} are present. Save every page of one complete export.`);
  }
  return totals.size > 1;
}

/** @param {{ name: string, text: string }[]} files */
export function readExport(files) {
  if (files.length === 0) fail('The input directory has no saved responses.');
  const pages = files.map(readPage);
  const distinct = distinctPages(pages);
  const people = distinct.filter((page) => page.kind === 'Person');
  const households = distinct.filter((page) => page.kind === 'Household');
  const empty = distinct.filter((page) => page.kind === null);
  if (empty.some((page) => !page.final)) fail('A saved page has no records but says more pages follow. Save it again.');
  if (people.length === 0) fail('No people pages were found. Save the people_search responses.');
  if (households.length === 0 && !empty.some((page) => page.total === 0)) {
    fail('No household pages were found. Save the people_households responses too, even when there are no households.');
  }

  const emptyFinals = empty.filter((page) => page.total > 0);
  const groups = splitByStatus(people);
  if (households.length > 0) groups.push({ label: 'households', pages: households });
  const changed = groups.map((group) => checkComplete(group, emptyFinals)).some(Boolean);
  if (emptyFinals.length > 0) fail('A saved page reports records but holds none. Save it again.');

  return {
    people: mergeRecords(people, 'people'),
    households: mergeRecords(households, 'households'),
    changed,
    repeatedPages: pages.length - distinct.length,
    peoplePages: people.length,
    householdPages: households.length,
  };
}
