import { isSupportedLocale, toSupportedLocale, type SupportedLocale } from './locales';
import { readSnapshotBatch, type AppDb, type AppDbResult, type SnapshotBackend } from './appDb';
import { hasAreaAccess } from './adminAreas';
import { isValidDateStr } from './dates';
import { databaseErrorMentions, isCheckViolation, isForeignKeyViolation, isUniqueViolation } from './dbErrors';
import {
  isNewcomerFieldType,
  normalizeNewcomerEmail,
  normalizeNewcomerPhone,
  type NewcomerFieldType,
  type NewcomerQueueFilters,
  type ValidatedNewcomerAnswer,
  type ValidatedNewcomerIntake,
} from './newcomerValidation';
import type { SessionUser } from './types';

const UTF8 = new TextEncoder();

export class NewcomerInvalidError extends Error {
  readonly code = 'newcomer_invalid' as const;
  constructor() { super('Newcomer input is invalid'); this.name = 'NewcomerInvalidError'; }
}

export class NewcomerForbiddenError extends Error {
  readonly code = 'newcomer_forbidden' as const;
  constructor() { super('Newcomer access is forbidden'); this.name = 'NewcomerForbiddenError'; }
}

export class NewcomerLimitError extends Error {
  readonly code = 'newcomer_limit' as const;
  constructor() { super('Newcomer result exceeds its safe limit'); this.name = 'NewcomerLimitError'; }
}

export class NewcomerConflictError extends Error {
  readonly code = 'newcomer_conflict' as const;
  constructor() { super('Newcomer data conflicts with current state'); this.name = 'NewcomerConflictError'; }
}

export class NewcomerEmailRequiredError extends Error {
  readonly code = 'newcomer_email_required' as const;
  constructor() { super('A current email is required to create a visitor'); this.name = 'NewcomerEmailRequiredError'; }
}

export class NewcomerPersistenceError extends Error {
  readonly code = 'newcomer_failed' as const;
  constructor() { super('Newcomer persistence failed'); this.name = 'NewcomerPersistenceError'; }
}

export class NewcomerOutcomeUnknownError extends Error {
  readonly code = 'newcomer_outcome_unknown' as const;
  readonly operationId: string;
  constructor(operationId: string) {
    super('Newcomer operation outcome is unknown');
    this.name = 'NewcomerOutcomeUnknownError';
    this.operationId = operationId;
  }
}

export const NEWCOMER_DB_LIMITS = {
  statuses: 100,
  customFields: 100,
  allFields: 107,
  optionsPerField: 100,
  activeOptions: 1_000,
  allOptions: 10_000,
  serviceTypes: 100,
  answers: 100,
  notes: 5_000,
  activity: 5_000,
  historyPage: 50,
  maxHistoryPage: 100,
  duplicateHints: 25,
} as const;

type DataRow = Record<string, unknown>;

function plainRow(value: unknown, fields: readonly string[]): DataRow | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== fields.length || keys.some((key) => typeof key !== 'string' || !fields.includes(key))) {
      return null;
    }
    const row: DataRow = Object.create(null) as DataRow;
    for (const field of fields) {
      const descriptor = descriptors[field];
      if (!descriptor || !('value' in descriptor)) return null;
      row[field] = descriptor.value;
    }
    return row;
  } catch {
    return null;
  }
}

function plainOptionalRow(value: unknown, allowed: readonly string[], required: readonly string[]): DataRow | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== 'string' || !allowed.includes(key))
      || required.some((key) => !keys.includes(key))) return null;
    const row: DataRow = Object.create(null) as DataRow;
    for (const key of keys as string[]) {
      const descriptor = descriptors[key];
      if (!descriptor || !('value' in descriptor)) return null;
      row[key] = descriptor.value;
    }
    return row;
  } catch {
    return null;
  }
}

function capturedArray(value: unknown, maximumWithSentinel: number): unknown[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const lengthDescriptor = descriptors.length;
    if (!lengthDescriptor || !('value' in lengthDescriptor) || typeof lengthDescriptor.value !== 'number') return null;
    const length = lengthDescriptor.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > maximumWithSentinel) return null;
    // postgres.js returns a real Array with a fixed set of own, data-only
    // RowList metadata properties.  Accept those without dereferencing them;
    // every index and the length are still snapshotted exactly once below.
    const rowListMetadata = new Set(['count', 'state', 'command', 'columns', 'statement']);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (key === 'length') continue;
      if (typeof key !== 'string') return null;
      const index = /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : null;
      if (index !== null && index < length) continue;
      const descriptor = descriptors[key];
      if (!rowListMetadata.has(key) || !descriptor || !('value' in descriptor)) return null;
    }
    const output: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || !('value' in descriptor)) return null;
      output.push(descriptor.value);
    }
    return output;
  } catch {
    return null;
  }
}

function resultRows(result: unknown, sentinel: number): unknown[] {
  try {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new NewcomerPersistenceError();
    const descriptor = Object.getOwnPropertyDescriptor(result, 'results');
    if (!descriptor || !('value' in descriptor)) throw new NewcomerPersistenceError();
    const rows = capturedArray(descriptor.value, sentinel);
    if (!rows) throw new NewcomerPersistenceError();
    return rows;
  } catch (error) {
    if (error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

function batchResults(value: unknown, count: number): AppDbResult<unknown>[] {
  const results = capturedArray(value, count);
  if (!results || results.length !== count) throw new NewcomerPersistenceError();
  return results as AppDbResult<unknown>[];
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function positiveId(value: unknown): number | null {
  const parsed = integer(value);
  return parsed !== null && parsed > 0 && parsed <= 2_147_483_647 ? parsed : null;
}

function bool(value: unknown): boolean | null {
  const parsed = integer(value);
  return parsed === 0 ? false : parsed === 1 ? true : null;
}

function text(value: unknown, maximum = 10_000, nullable = false): string | null {
  if (value === null && nullable) return null;
  return typeof value === 'string' && UTF8.encode(value).byteLength <= maximum && !value.includes('\0') ? value : null;
}

function normalizedText(value: unknown, maximum: number, nullable = false): string | null {
  const captured = text(value, maximum, nullable);
  if (captured === null) return null;
  try {
    return captured.length > 0 && captured === captured.trim() && captured === captured.normalize('NFC')
      ? captured
      : null;
  } catch {
    return null;
  }
}

function positiveTextId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= 2_147_483_647 ? parsed : null;
}

function timestamp(value: unknown, nullable = false): string | null {
  if (value === null && nullable) return null;
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)
    && isValidDateStr(value.slice(0, 10))
    ? value
    : null;
}

function locale(value: unknown): SupportedLocale | null {
  return toSupportedLocale(value);
}

function validUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function assertLocale(value: unknown): asserts value is SupportedLocale {
  if (!isSupportedLocale(value)) throw new NewcomerInvalidError();
}

function assertPrivateAccess(user: SessionUser | null): asserts user is SessionUser {
  if (!hasAreaAccess(user, 'newcomers')) throw new NewcomerForbiddenError();
}

function snapshot(
  db: AppDb,
  backend: SnapshotBackend,
  statements: ReturnType<AppDb['prepare']>[],
): Promise<AppDbResult<unknown>[]> {
  return readSnapshotBatch<unknown>(db, backend, statements);
}

interface ConfigurationFieldOption {
  value: string;
  label: string;
  active: boolean;
  sort: number;
}

const STATUS_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD_KEY = STATUS_KEY;
const OPTION_VALUE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const CORE_STATUSES = new Map<number, { key: string; category: 'open' | 'closed' }>([
  [1, { key: 'new', category: 'open' }],
  [2, { key: 'assigned', category: 'open' }],
  [3, { key: 'contacted', category: 'open' }],
  [4, { key: 'connected', category: 'closed' }],
  [5, { key: 'closed', category: 'closed' }],
]);
const CORE_FIELDS = new Map<number, { key: string; type: NewcomerFieldType }>([
  [1, { key: 'name', type: 'text' }],
  [2, { key: 'email', type: 'text' }],
  [3, { key: 'phone', type: 'text' }],
  [4, { key: 'preferred_language', type: 'select' }],
  [5, { key: 'visit_date', type: 'text' }],
  [6, { key: 'service_type', type: 'select' }],
  [7, { key: 'contact_consent', type: 'checkbox' }],
]);

export interface NewcomerConfigurationField {
  id: number;
  key: string;
  type: NewcomerFieldType;
  required: boolean;
  active: boolean;
  sort: number;
  fixed: boolean;
  label: string;
  help: string | null;
  options: ConfigurationFieldOption[];
}

export interface NewcomerConfigurationStatus {
  id: number;
  key: string;
  category: 'open' | 'closed';
  sort: number;
  active: boolean;
  initial: boolean;
  label: string;
}

export interface NewcomerAdminConfiguration {
  statuses: NewcomerConfigurationStatus[];
  fields: NewcomerConfigurationField[];
  serviceTypes: Array<{ id: number; label: string }>;
}

export interface NewcomerFormDefinition {
  activeServiceTypeIds: number[];
  fields: Array<{
    id: number;
    key: string;
    type: NewcomerFieldType;
    required: boolean;
    label: string;
    help: string | null;
    options: Array<{ value: string; label: string }>;
  }>;
}

function configStatements(db: AppDb, requested: SupportedLocale, activeOnly: boolean) {
  const statusWhere = activeOnly ? 'WHERE status.active=1' : '';
  const fieldWhere = activeOnly ? 'WHERE field.active=1 AND field.id>7' : '';
  const optionWhere = activeOnly ? 'WHERE option.active=1 AND field.active=1 AND field.id>7' : '';
  const optionLimit = activeOnly ? 1_001 : 10_001;
  return [
    db.prepare(`
      SELECT status.id,status.key,status.category,status.sort,status.active,status.is_initial,
             COALESCE(localized.label,english.label,status.key) AS label
      FROM newcomer_statuses status
      LEFT JOIN newcomer_status_i18n localized ON localized.status_id=status.id AND localized.locale=?
      LEFT JOIN newcomer_status_i18n english ON english.status_id=status.id AND english.locale='en'
      ${statusWhere}
      ORDER BY status.sort,status.id
      LIMIT 101
    `).bind(requested),
    db.prepare(`
      SELECT field.id,field.key,field.type,field.required,field.active,field.sort,field.fixed,
             COALESCE(localized.label,english.label,field.key) AS label,
             COALESCE(localized.help,english.help) AS help
      FROM newcomer_fields field
      LEFT JOIN newcomer_field_i18n localized ON localized.field_id=field.id AND localized.locale=?
      LEFT JOIN newcomer_field_i18n english ON english.field_id=field.id AND english.locale='en'
      ${fieldWhere}
      ORDER BY field.sort,field.id
      LIMIT 108
    `).bind(requested),
    db.prepare(`
      SELECT option.field_id,option.value,option.sort,option.active,
             COALESCE(localized.label,english.label,option.value) AS label
      FROM newcomer_field_options option
      JOIN newcomer_fields field ON field.id=option.field_id
      LEFT JOIN newcomer_field_option_i18n localized
        ON localized.field_id=option.field_id AND localized.value=option.value AND localized.locale=?
      LEFT JOIN newcomer_field_option_i18n english
        ON english.field_id=option.field_id AND english.value=option.value AND english.locale='en'
      ${optionWhere}
      ORDER BY option.field_id,option.sort,option.value
      LIMIT ${optionLimit}
    `).bind(requested),
    db.prepare(`
      SELECT service.id,service.sort,COALESCE(localized.name,english.name,'service-' || service.id) AS label
      FROM service_types service
      LEFT JOIN service_type_i18n localized
        ON localized.service_type_id=service.id AND localized.locale=?
      LEFT JOIN service_type_i18n english
        ON english.service_type_id=service.id AND english.locale='en'
      WHERE service.deleted_at IS NULL
      ORDER BY service.sort,service.id
      LIMIT 101
    `).bind(requested),
    db.prepare(`
      SELECT option.field_id
      FROM newcomer_field_options option
      WHERE option.active=1
      ORDER BY option.field_id,option.sort,option.value
      LIMIT 1001
    `),
  ];
}

function decodeConfiguration(resultsValue: unknown, activeOnly: boolean): NewcomerAdminConfiguration {
  const results = batchResults(resultsValue, 5);
  const statusRows = resultRows(results[0], 101);
  const fieldRows = resultRows(results[1], 108);
  const optionRows = resultRows(results[2], activeOnly ? 1001 : 10_001);
  const serviceRows = resultRows(results[3], 101);
  const activeOptionRows = resultRows(results[4], 1001);
  if (statusRows.length > NEWCOMER_DB_LIMITS.statuses) throw new NewcomerLimitError();
  const fieldMaximum = activeOnly ? NEWCOMER_DB_LIMITS.customFields : NEWCOMER_DB_LIMITS.allFields;
  const optionMaximum = activeOnly ? NEWCOMER_DB_LIMITS.activeOptions : NEWCOMER_DB_LIMITS.allOptions;
  if (fieldRows.length > fieldMaximum || optionRows.length > optionMaximum
    || activeOptionRows.length > NEWCOMER_DB_LIMITS.activeOptions) {
    throw new NewcomerLimitError();
  }
  if (serviceRows.length > NEWCOMER_DB_LIMITS.serviceTypes) throw new NewcomerLimitError();
  for (const value of activeOptionRows) {
    const row = plainRow(value, ['field_id']);
    if (!row || positiveId(row.field_id) === null) throw new NewcomerPersistenceError();
  }

  const statusIds = new Set<number>();
  const statusKeys = new Set<string>();
  let previousStatus: [number, number] | null = null;
  const statuses: NewcomerConfigurationStatus[] = statusRows.map((value) => {
    const row = plainRow(value, ['id', 'key', 'category', 'sort', 'active', 'is_initial', 'label']);
    const id = row ? positiveId(row.id) : null;
    const key = row && typeof row.key === 'string' && STATUS_KEY.test(row.key) ? row.key : null;
    const sort = row ? integer(row.sort) : null;
    const active = row ? bool(row.active) : null;
    const initial = row ? bool(row.is_initial) : null;
    const label = row ? normalizedText(row.label, 100) : null;
    const category = row?.category === 'open' || row?.category === 'closed' ? row.category : null;
    if (id === null || !key || sort === null || sort < 0 || sort > 100_000 || active === null || initial === null
      || !label || !category || statusIds.has(id) || statusKeys.has(key) || (initial && (!active || category !== 'open'))) {
      throw new NewcomerPersistenceError();
    }
    const core = CORE_STATUSES.get(id);
    if ((core && (core.key !== key || core.category !== category)) || (!core && id <= 5)) throw new NewcomerPersistenceError();
    const ordering: [number, number] = [sort, id];
    if (previousStatus && (ordering[0] < previousStatus[0]
      || (ordering[0] === previousStatus[0] && ordering[1] <= previousStatus[1]))) throw new NewcomerPersistenceError();
    previousStatus = ordering;
    statusIds.add(id);
    statusKeys.add(key);
    return { id, key, category, sort, active, initial, label };
  });
  let initials = 0;
  for (const status of statuses) if (status.active && status.category === 'open' && status.initial) initials += 1;
  if (initials !== 1 || (!activeOnly && [...CORE_STATUSES.keys()].some((id) => !statusIds.has(id)))) {
    throw new NewcomerPersistenceError();
  }

  const fieldsById = new Map<number, NewcomerConfigurationField>();
  const fieldKeys = new Set<string>();
  let previousField: [number, number] | null = null;
  const fields: NewcomerConfigurationField[] = fieldRows.map((value) => {
    const row = plainRow(value, ['id', 'key', 'type', 'required', 'active', 'sort', 'fixed', 'label', 'help']);
    const id = row ? positiveId(row.id) : null;
    const key = row && typeof row.key === 'string' && FIELD_KEY.test(row.key) ? row.key : null;
    const type = row && isNewcomerFieldType(row.type) ? row.type : null;
    const required = row ? bool(row.required) : null;
    const active = row ? bool(row.active) : null;
    const sort = row ? integer(row.sort) : null;
    const fixed = row ? bool(row.fixed) : null;
    const label = row ? normalizedText(row.label, 100) : null;
    const help = row ? normalizedText(row.help, 500, true) : null;
    if (id === null || !key || !type || required === null || active === null || sort === null || sort < 0 || sort > 100_000
      || fixed === null || !label || (row?.help !== null && help === null) || fieldsById.has(id) || fieldKeys.has(key)) {
      throw new NewcomerPersistenceError();
    }
    const core = CORE_FIELDS.get(id);
    if (activeOnly) {
      if (core || id <= 7 || !active || fixed) throw new NewcomerPersistenceError();
    } else if (core) {
      if (core.key !== key || core.type !== type || required || !active || !fixed) throw new NewcomerPersistenceError();
    } else if (id <= 7 || fixed) throw new NewcomerPersistenceError();
    const ordering: [number, number] = [sort, id];
    if (previousField && (ordering[0] < previousField[0]
      || (ordering[0] === previousField[0] && ordering[1] <= previousField[1]))) throw new NewcomerPersistenceError();
    previousField = ordering;
    const field = { id, key, type, required, active, sort, fixed, label, help, options: [] };
    fieldsById.set(id, field);
    fieldKeys.add(key);
    return field;
  });
  if (!activeOnly && [...CORE_FIELDS.keys()].some((id) => !fieldsById.has(id))) throw new NewcomerPersistenceError();
  const optionCounts = new Map<number, number>();
  const optionKeys = new Set<string>();
  let previousOption: [number, number, string] | null = null;
  for (const value of optionRows) {
    const row = plainRow(value, ['field_id', 'value', 'sort', 'active', 'label']);
    const fieldId = row ? positiveId(row.field_id) : null;
    const optionValue = row && typeof row.value === 'string' && OPTION_VALUE.test(row.value) ? row.value : null;
    const sort = row ? integer(row.sort) : null;
    const active = row ? bool(row.active) : null;
    const label = row ? normalizedText(row.label, 100) : null;
    if (fieldId === null) throw new NewcomerPersistenceError();
    const field = fieldsById.get(fieldId);
    const compound = `${fieldId}:${optionValue ?? ''}`;
    if (!field || field.fixed || field.type !== 'select' || !optionValue || sort === null || sort < 0 || sort > 100_000
      || active === null || (activeOnly && !active) || !label || optionKeys.has(compound)) throw new NewcomerPersistenceError();
    const ordering: [number, number, string] = [fieldId, sort, optionValue];
    if (previousOption && (ordering[0] < previousOption[0]
      || (ordering[0] === previousOption[0] && (ordering[1] < previousOption[1]
        || (ordering[1] === previousOption[1] && ordering[2] <= previousOption[2]))))) throw new NewcomerPersistenceError();
    previousOption = ordering;
    optionKeys.add(compound);
    const count = (optionCounts.get(fieldId) ?? 0) + 1;
    if (count > NEWCOMER_DB_LIMITS.optionsPerField) throw new NewcomerLimitError();
    optionCounts.set(fieldId, count);
    field.options.push({ value: optionValue, label, active, sort });
  }
  for (const field of fields) {
    if (field.type === 'select' && !field.fixed && !field.options.some((option) => option.active)) {
      throw new NewcomerPersistenceError();
    }
    if (field.type !== 'select' && field.options.length > 0) throw new NewcomerPersistenceError();
  }
  const serviceIds = new Set<number>();
  let previousService: [number, number] | null = null;
  const serviceTypes = serviceRows.map((value) => {
    const row = plainRow(value, ['id', 'sort', 'label']);
    const id = row ? positiveId(row.id) : null;
    const sort = row ? integer(row.sort) : null;
    const label = row ? normalizedText(row.label, 1_000) : null;
    if (id === null || sort === null || sort < 0 || sort > 100_000 || !label || serviceIds.has(id)) {
      throw new NewcomerPersistenceError();
    }
    const ordering: [number, number] = [sort, id];
    if (previousService && (ordering[0] < previousService[0]
      || (ordering[0] === previousService[0] && ordering[1] <= previousService[1]))) throw new NewcomerPersistenceError();
    previousService = ordering;
    serviceIds.add(id);
    return { id, label };
  });
  return { statuses, fields, serviceTypes };
}

async function readConfiguration(
  db: AppDb,
  backend: SnapshotBackend,
  requested: SupportedLocale,
  activeOnly: boolean,
): Promise<NewcomerAdminConfiguration> {
  try {
    return decodeConfiguration(await snapshot(db, backend, configStatements(db, requested, activeOnly)), activeOnly);
  } catch (error) {
    if (error instanceof NewcomerLimitError || error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

export async function listNewcomerFormDefinition(
  db: AppDb,
  backend: SnapshotBackend,
  requested: SupportedLocale,
): Promise<NewcomerFormDefinition> {
  assertLocale(requested);
  const config = await readConfiguration(db, backend, requested, true);
  return {
    activeServiceTypeIds: config.serviceTypes.map((service) => service.id),
    fields: config.fields.map((field) => ({
      id: field.id,
      key: field.key,
      type: field.type,
      required: field.required,
      label: field.label,
      help: field.help,
      options: field.options.map((option) => ({ value: option.value, label: option.label })),
    })),
  };
}

export async function listNewcomerAdminConfiguration(
  db: AppDb,
  backend: SnapshotBackend,
  user: SessionUser | null,
  requested: SupportedLocale,
): Promise<NewcomerAdminConfiguration> {
  assertSuperAdmin(user);
  assertLocale(requested);
  return readConfiguration(db, backend, requested, false);
}

export async function listNewcomerStaffStatuses(
  db: AppDb,
  backend: SnapshotBackend,
  user: SessionUser | null,
  requested: SupportedLocale,
): Promise<NewcomerConfigurationStatus[]> {
  assertPrivateAccess(user);
  assertLocale(requested);
  return (await readConfiguration(db, backend, requested, true)).statuses;
}

export interface NewcomerQueueRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  locale: SupportedLocale;
  visitDate: string;
  serviceTypeId: number | null;
  serviceLabel: string | null;
  consent: boolean;
  source: 'public' | 'staff';
  statusId: number;
  statusLabel: string;
  assigneePersonId: number | null;
  nextFollowUpDate: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Null while staff have not linked the card to anybody. */
  linkedPersonId: number | null;
}

function queueRow(value: unknown): NewcomerQueueRow {
  const row = plainRow(value, [
    'id', 'name', 'email', 'phone', 'locale', 'visit_date', 'service_type_id', 'service_label',
    'contact_consent_at', 'source', 'status_id', 'status_label', 'assignee_person_id',
    'next_follow_up_date', 'version', 'created_at', 'updated_at', 'linked_person_id',
  ]);
  const id = row && validUuid(row.id) ? row.id : null;
  const name = row ? normalizedText(row.name, 200) : null;
  const email = row ? text(row.email, 254, true) : null;
  const phone = row ? text(row.phone, 16, true) : null;
  const normalizedEmail = email === null ? null : normalizeNewcomerEmail(email);
  const normalizedPhone = phone === null ? null : normalizeNewcomerPhone(phone);
  const selectedLocale = row ? locale(row.locale) : null;
  const visitDate = row && typeof row.visit_date === 'string' && isValidDateStr(row.visit_date) ? row.visit_date : null;
  const serviceTypeId = row?.service_type_id === null ? null : positiveId(row?.service_type_id);
  const serviceLabel = row ? normalizedText(row.service_label, 1_000, true) : null;
  const consentAt = row ? timestamp(row.contact_consent_at, true) : null;
  const source = row?.source === 'public' || row?.source === 'staff' ? row.source : null;
  const statusId = row ? positiveId(row.status_id) : null;
  const statusLabel = row ? normalizedText(row.status_label, 100) : null;
  const assigneePersonId = row?.assignee_person_id === null ? null : positiveId(row?.assignee_person_id);
  const linkedPersonId = row?.linked_person_id === null ? null : positiveId(row?.linked_person_id);
  const nextFollowUpDate = row?.next_follow_up_date === null
    ? null
    : typeof row?.next_follow_up_date === 'string' && isValidDateStr(row.next_follow_up_date)
      ? row.next_follow_up_date : null;
  const version = row ? integer(row.version) : null;
  const createdAt = row ? timestamp(row.created_at) : null;
  const updatedAt = row ? timestamp(row.updated_at) : null;
  if (
    !id || !name || !selectedLocale || !visitDate || source === null || statusId === null || !statusLabel
    || version === null || version < 0 || version > 2_147_483_647 || !createdAt || !updatedAt
    || (row?.service_type_id !== null && serviceTypeId === null)
    || (serviceTypeId !== null && serviceLabel === null)
    || (serviceTypeId === null && serviceLabel !== null)
    || (row?.email !== null && (email === null || !normalizedEmail?.ok || normalizedEmail.value !== email))
    || (row?.phone !== null && (phone === null || !normalizedPhone?.ok || normalizedPhone.value !== phone))
    || (row?.assignee_person_id !== null && assigneePersonId === null)
    || (row?.linked_person_id !== null && linkedPersonId === null)
    || (row?.next_follow_up_date !== null && nextFollowUpDate === null)
    || (row?.contact_consent_at !== null && consentAt === null)
  ) throw new NewcomerPersistenceError();
  return {
    id, name, email, phone, locale: selectedLocale, visitDate, serviceTypeId, serviceLabel,
    consent: consentAt !== null, source, statusId, statusLabel, assigneePersonId,
    nextFollowUpDate, version, createdAt, updatedAt, linkedPersonId,
  };
}

export interface NewcomerQueuePage {
  rows: NewcomerQueueRow[];
  page: number;
  limit: number;
  hasNext: boolean;
}

export async function listNewcomerQueue(
  db: AppDb,
  user: SessionUser | null,
  requested: SupportedLocale,
  filters: NewcomerQueueFilters,
  today: string,
): Promise<NewcomerQueuePage> {
  assertPrivateAccess(user);
  assertLocale(requested);
  const captured = plainOptionalRow(filters, [
    'statusId', 'assigneePersonId', 'due', 'visitFrom', 'visitTo', 'serviceTypeId', 'source', 'page', 'limit',
  ], ['page', 'limit']);
  const page = captured ? integer(captured.page) : null;
  const limit = captured ? integer(captured.limit) : null;
  if (!captured || !isValidDateStr(today) || page === null || page < 1 || page > 10_000
    || limit === null || limit < 1 || limit > 100) {
    throw new NewcomerInvalidError();
  }
  const conditions = ['submission.deleted_at IS NULL'];
  const values: unknown[] = [requested];
  const idFilter = (column: string, value: unknown) => {
    if (value === undefined) return;
    if (positiveId(value) === null) throw new NewcomerInvalidError();
    conditions.push(`${column}=?`);
    values.push(value);
  };
  idFilter('submission.status_id', captured.statusId);
  idFilter('submission.assignee_person_id', captured.assigneePersonId);
  idFilter('submission.service_type_id', captured.serviceTypeId);
  if (captured.due === 'overdue') {
    conditions.push('submission.next_follow_up_date IS NOT NULL AND submission.next_follow_up_date<?');
    values.push(today);
  } else if (captured.due === 'scheduled') conditions.push('submission.next_follow_up_date IS NOT NULL');
  else if (captured.due === 'none') conditions.push('submission.next_follow_up_date IS NULL');
  else if (captured.due !== undefined && captured.due !== 'all') throw new NewcomerInvalidError();
  if (captured.visitFrom !== undefined) {
    if (typeof captured.visitFrom !== 'string' || !isValidDateStr(captured.visitFrom)) throw new NewcomerInvalidError();
    conditions.push('submission.visit_date>=?'); values.push(captured.visitFrom);
  }
  if (captured.visitTo !== undefined) {
    if (typeof captured.visitTo !== 'string' || !isValidDateStr(captured.visitTo)) throw new NewcomerInvalidError();
    conditions.push('submission.visit_date<=?'); values.push(captured.visitTo);
  }
  if (typeof captured.visitFrom === 'string' && typeof captured.visitTo === 'string'
    && captured.visitFrom > captured.visitTo) throw new NewcomerInvalidError();
  if (captured.source !== undefined) {
    if (captured.source !== 'public' && captured.source !== 'staff') throw new NewcomerInvalidError();
    conditions.push('submission.source=?'); values.push(captured.source);
  }
  const offset = (page - 1) * limit;
  values.push(limit + 1, offset);
  try {
    const result = await db.prepare(`
      SELECT submission.id,submission.name,submission.email,submission.phone,submission.locale,
             submission.visit_date,submission.service_type_id,
             COALESCE(service_local.name,service_en.name,'service-' || service.id) AS service_label,
             submission.contact_consent_at,submission.source,submission.status_id,
             COALESCE(status_local.label,status_en.label,status.key) AS status_label,
             submission.assignee_person_id,submission.next_follow_up_date,submission.version,
             submission.created_at,submission.updated_at,submission.linked_person_id
      FROM newcomer_submissions submission
      JOIN newcomer_statuses status ON status.id=submission.status_id
      LEFT JOIN newcomer_status_i18n status_local
        ON status_local.status_id=status.id AND status_local.locale=?
      LEFT JOIN newcomer_status_i18n status_en
        ON status_en.status_id=status.id AND status_en.locale='en'
      LEFT JOIN service_types service ON service.id=submission.service_type_id
      LEFT JOIN service_type_i18n service_local
        ON service_local.service_type_id=service.id AND service_local.locale=?1
      LEFT JOIN service_type_i18n service_en
        ON service_en.service_type_id=service.id AND service_en.locale='en'
      WHERE ${conditions.join(' AND ')}
      ORDER BY submission.updated_at DESC,submission.id DESC
      LIMIT ? OFFSET ?
    `).bind(...values).all<unknown>();
    const rows = resultRows(result, limit + 1);
    const decodedRows = rows.map(queueRow);
    const submissionIds = new Set<string>();
    let previous: NewcomerQueueRow | null = null;
    for (const row of decodedRows) {
      if (submissionIds.has(row.id)
        || (previous && (previous.updatedAt < row.updatedAt
          || (previous.updatedAt === row.updatedAt && previous.id <= row.id)))) {
        throw new NewcomerPersistenceError();
      }
      submissionIds.add(row.id);
      previous = row;
    }
    const hasNext = decodedRows.length > limit;
    return { rows: decodedRows.slice(0, limit), page, limit, hasNext };
  } catch (error) {
    if (error instanceof NewcomerInvalidError || error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

export interface NewcomerDetail {
  submission: NewcomerQueueRow & { closedAt: string | null };
  answers: Array<{ fieldId: number; fieldLabel: string; value: string }>;
  notes: NewcomerHistoryPage<NewcomerNote>;
  activity: NewcomerHistoryPage<NewcomerActivity>;
}

export interface NewcomerHistoryCursor { createdAt: string; id: string }
export interface NewcomerHistoryInput {
  limit?: number;
  noteCursor?: NewcomerHistoryCursor;
  activityCursor?: NewcomerHistoryCursor;
}
export interface NewcomerHistoryPage<T> {
  items: T[];
  hasNext: boolean;
  nextCursor: NewcomerHistoryCursor | null;
}
export interface NewcomerNote { id: string; authorPersonId: number; body: string; createdAt: string }
export interface NewcomerActivity {
  id: string;
  actorPersonId: number | null;
  kind: NewcomerActivityKind;
  metadata: Record<string, string | number>;
  createdAt: string;
}

export const NEWCOMER_ACTIVITY_KINDS = [
  'submission_created', 'assigned', 'status_changed', 'follow_up_scheduled',
  'note_added', 'person_linked', 'visitor_created',
] as const;
export type NewcomerActivityKind = typeof NEWCOMER_ACTIVITY_KINDS[number];

function isActivityKind(value: unknown): value is NewcomerActivityKind {
  return value === 'submission_created' || value === 'assigned' || value === 'status_changed'
    || value === 'follow_up_scheduled' || value === 'note_added' || value === 'person_linked'
    || value === 'visitor_created';
}

function parsedMetadata(value: unknown): DataRow | null {
  if (typeof value !== 'string' || UTF8.encode(value).byteLength > 512) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const prototype = Object.getPrototypeOf(parsed);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(parsed) as Record<string, PropertyDescriptor>;
    const output: DataRow = Object.create(null) as DataRow;
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== 'string') return null;
      const descriptor = descriptors[key];
      if (!descriptor || !('value' in descriptor)) return null;
      output[key] = descriptor.value;
    }
    return output;
  } catch {
    return null;
  }
}

function exactKeys(row: DataRow, expected: readonly string[]): boolean {
  const keys = Object.keys(row);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

export function decodeNewcomerActivityMetadata(
  kind: NewcomerActivityKind,
  value: unknown,
): Record<string, string | number> | null {
  const row = parsedMetadata(value);
  if (!row) return null;
  const output: Record<string, string | number> = Object.create(null) as Record<string, string | number>;
  if (kind === 'submission_created') return exactKeys(row, []) ? output : null;
  if (kind === 'assigned') {
    const keys = Object.keys(row);
    if (keys.length < 1 || keys.length > 2
      || keys.some((key) => key !== 'from_assignee_person_id' && key !== 'to_assignee_person_id')) return null;
    for (const key of keys) {
      const id = positiveId(row[key]);
      if (id === null) return null;
      output[key] = id;
    }
    return output;
  }
  if (kind === 'status_changed') {
    if (!exactKeys(row, ['from_status_id', 'to_status_id'])) return null;
    const from = positiveId(row.from_status_id);
    const to = positiveId(row.to_status_id);
    if (from === null || to === null) return null;
    output.from_status_id = from;
    output.to_status_id = to;
    return output;
  }
  if (kind === 'follow_up_scheduled') {
    if (exactKeys(row, [])) return output;
    if (!exactKeys(row, ['follow_up_date']) || typeof row.follow_up_date !== 'string' || !isValidDateStr(row.follow_up_date)) return null;
    output.follow_up_date = row.follow_up_date;
    return output;
  }
  if (kind === 'note_added') {
    if (!exactKeys(row, ['note_id']) || !validUuid(row.note_id)) return null;
    output.note_id = row.note_id;
    return output;
  }
  if (!exactKeys(row, ['person_id'])) return null;
  const personId = positiveId(row.person_id);
  if (personId === null) return null;
  output.person_id = personId;
  return output;
}

function historyCursor(value: unknown): NewcomerHistoryCursor | null {
  const row = plainRow(value, ['createdAt', 'id']);
  const createdAt = row ? timestamp(row.createdAt) : null;
  const id = row && validUuid(row.id) ? row.id : null;
  return createdAt && id ? { createdAt, id } : null;
}

function historyInput(value: unknown): Required<Pick<NewcomerHistoryInput, 'limit'>>
  & Pick<NewcomerHistoryInput, 'noteCursor' | 'activityCursor'> {
  if (value === undefined) return { limit: NEWCOMER_DB_LIMITS.historyPage };
  const row = plainOptionalRow(value, ['limit', 'noteCursor', 'activityCursor'], []);
  if (!row) throw new NewcomerInvalidError();
  const limit = row.limit === undefined ? NEWCOMER_DB_LIMITS.historyPage : integer(row.limit);
  if (limit === null || limit < 1 || limit > NEWCOMER_DB_LIMITS.maxHistoryPage) throw new NewcomerInvalidError();
  const noteCursor = row.noteCursor === undefined ? undefined : historyCursor(row.noteCursor);
  const activityCursor = row.activityCursor === undefined ? undefined : historyCursor(row.activityCursor);
  if ((row.noteCursor !== undefined && !noteCursor) || (row.activityCursor !== undefined && !activityCursor)) {
    throw new NewcomerInvalidError();
  }
  return { limit, ...(noteCursor ? { noteCursor } : {}), ...(activityCursor ? { activityCursor } : {}) };
}

function historyCondition(cursor: NewcomerHistoryCursor | undefined): { sql: string; values: unknown[] } {
  return cursor
    ? { sql: 'AND (created_at<? OR (created_at=? AND id<?))', values: [cursor.createdAt, cursor.createdAt, cursor.id] }
    : { sql: '', values: [] };
}

export async function getNewcomerDetail(
  db: AppDb,
  backend: SnapshotBackend,
  user: SessionUser | null,
  submissionId: string,
  requested: SupportedLocale,
  history?: NewcomerHistoryInput,
): Promise<NewcomerDetail | null> {
  assertPrivateAccess(user);
  assertLocale(requested);
  if (!validUuid(submissionId)) throw new NewcomerInvalidError();
  const capturedHistory = historyInput(history);
  const notesFilter = historyCondition(capturedHistory.noteCursor);
  const activityFilter = historyCondition(capturedHistory.activityCursor);
  const statements = [
    db.prepare(`
      SELECT submission.id,submission.name,submission.email,submission.phone,submission.locale,
             submission.visit_date,submission.service_type_id,
             COALESCE(service_local.name,service_en.name,'service-' || service.id) AS service_label,
             submission.contact_consent_at,submission.source,submission.status_id,
             COALESCE(status_local.label,status_en.label,status.key) AS status_label,
             submission.assignee_person_id,submission.next_follow_up_date,submission.version,
             submission.created_at,submission.updated_at,submission.linked_person_id,submission.closed_at
      FROM newcomer_submissions submission
      JOIN newcomer_statuses status ON status.id=submission.status_id
      LEFT JOIN newcomer_status_i18n status_local ON status_local.status_id=status.id AND status_local.locale=?1
      LEFT JOIN newcomer_status_i18n status_en ON status_en.status_id=status.id AND status_en.locale='en'
      LEFT JOIN service_types service ON service.id=submission.service_type_id
      LEFT JOIN service_type_i18n service_local ON service_local.service_type_id=service.id AND service_local.locale=?1
      LEFT JOIN service_type_i18n service_en ON service_en.service_type_id=service.id AND service_en.locale='en'
      WHERE submission.id=?2 AND submission.deleted_at IS NULL
      LIMIT 2
    `).bind(requested, submissionId),
    db.prepare(`
      SELECT answer.field_id,field.sort AS field_sort,
             COALESCE(localized.label,english.label,field.key) AS field_label,answer.value
      FROM newcomer_answers answer JOIN newcomer_fields field ON field.id=answer.field_id
      LEFT JOIN newcomer_field_i18n localized ON localized.field_id=field.id AND localized.locale=?1
      LEFT JOIN newcomer_field_i18n english ON english.field_id=field.id AND english.locale='en'
      WHERE answer.submission_id=?2 ORDER BY field.sort,field.id LIMIT 101
    `).bind(requested, submissionId),
    db.prepare(`SELECT id,author_person_id,body,created_at FROM newcomer_notes
      WHERE submission_id=? ${notesFilter.sql}
      ORDER BY created_at DESC,id DESC LIMIT ?`)
      .bind(submissionId, ...notesFilter.values, capturedHistory.limit + 1),
    db.prepare(`SELECT id,actor_person_id,kind,metadata_json,created_at FROM newcomer_activity
      WHERE submission_id=? ${activityFilter.sql}
      ORDER BY created_at DESC,id DESC LIMIT ?`)
      .bind(submissionId, ...activityFilter.values, capturedHistory.limit + 1),
  ];
  try {
    const results = batchResults(await snapshot(db, backend, statements), 4);
    const submissionRows = resultRows(results[0], 2);
    if (submissionRows.length === 0) return null;
    if (submissionRows.length !== 1) throw new NewcomerPersistenceError();
    const rawSubmission = plainRow(submissionRows[0], [
      'id', 'name', 'email', 'phone', 'locale', 'visit_date', 'service_type_id', 'service_label',
      'contact_consent_at', 'source', 'status_id', 'status_label', 'assignee_person_id',
      'next_follow_up_date', 'version', 'created_at', 'updated_at', 'linked_person_id', 'closed_at',
    ]);
    if (!rawSubmission) throw new NewcomerPersistenceError();
    const baseValue: DataRow = Object.create(null) as DataRow;
    for (const key of [
      'id', 'name', 'email', 'phone', 'locale', 'visit_date', 'service_type_id', 'service_label',
      'contact_consent_at', 'source', 'status_id', 'status_label', 'assignee_person_id',
      'next_follow_up_date', 'version', 'created_at', 'updated_at', 'linked_person_id',
    ]) baseValue[key] = rawSubmission[key];
    const base = queueRow(baseValue);
    const closedAt = timestamp(rawSubmission.closed_at, true);
    if (rawSubmission.closed_at !== null && closedAt === null) {
      throw new NewcomerPersistenceError();
    }
    const answerRows = resultRows(results[1], 101);
    if (answerRows.length > NEWCOMER_DB_LIMITS.answers) throw new NewcomerLimitError();
    const answerFieldIds = new Set<number>();
    let previousAnswer: [number, number] | null = null;
    const answers = answerRows.map((value) => {
      const row = plainRow(value, ['field_id', 'field_sort', 'field_label', 'value']);
      const fieldId = row ? positiveId(row.field_id) : null;
      const fieldSort = row ? integer(row.field_sort) : null;
      const fieldLabel = row ? normalizedText(row.field_label, 100) : null;
      const answerValue = row ? normalizedText(row.value, 4_000) : null;
      if (fieldId === null || fieldSort === null || fieldSort < 0 || fieldSort > 100_000
        || !fieldLabel || answerValue === null || answerFieldIds.has(fieldId)
        || (previousAnswer && (fieldSort < previousAnswer[0]
          || (fieldSort === previousAnswer[0] && fieldId <= previousAnswer[1])))) {
        throw new NewcomerPersistenceError();
      }
      answerFieldIds.add(fieldId);
      previousAnswer = [fieldSort, fieldId];
      return { fieldId, fieldLabel, value: answerValue };
    });
    const noteRows = resultRows(results[2], capturedHistory.limit + 1);
    const noteIds = new Set<string>();
    let previousNote: [string, string] | null = null;
    const notes = noteRows.map((value) => {
      const row = plainRow(value, ['id', 'author_person_id', 'body', 'created_at']);
      const id = row && validUuid(row.id) ? row.id : null;
      const authorPersonId = row ? positiveId(row.author_person_id) : null;
      const body = row ? normalizedText(row.body, 10_000) : null;
      const createdAt = row ? timestamp(row.created_at) : null;
      if (!id || authorPersonId === null || !body || !createdAt || noteIds.has(id)
        || (previousNote && (createdAt > previousNote[0] || (createdAt === previousNote[0] && id >= previousNote[1])))) {
        throw new NewcomerPersistenceError();
      }
      noteIds.add(id);
      previousNote = [createdAt, id];
      return { id, authorPersonId, body, createdAt };
    });
    const activityRows = resultRows(results[3], capturedHistory.limit + 1);
    const activityIds = new Set<string>();
    let previousActivity: [string, string] | null = null;
    const activity = activityRows.map((value) => {
      const row = plainRow(value, ['id', 'actor_person_id', 'kind', 'metadata_json', 'created_at']);
      const id = row && validUuid(row.id) ? row.id : null;
      const actorPersonId = row?.actor_person_id === null ? null : positiveId(row?.actor_person_id);
      const kind = row && isActivityKind(row.kind) ? row.kind : null;
      const metadata = row && kind ? decodeNewcomerActivityMetadata(kind, row.metadata_json) : null;
      const createdAt = row ? timestamp(row.created_at) : null;
      if (!id || (row?.actor_person_id !== null && actorPersonId === null) || !kind || !metadata || !createdAt
        || activityIds.has(id)
        || (previousActivity && (createdAt > previousActivity[0]
          || (createdAt === previousActivity[0] && id >= previousActivity[1])))) {
        throw new NewcomerPersistenceError();
      }
      activityIds.add(id);
      previousActivity = [createdAt, id];
      return { id, actorPersonId, kind, metadata, createdAt };
    });
    const noteItems = notes.slice(0, capturedHistory.limit);
    const activityItems = activity.slice(0, capturedHistory.limit);
    const noteLast = noteItems.at(-1);
    const activityLast = activityItems.at(-1);
    return {
      submission: { ...base, closedAt },
      answers,
      notes: {
        items: noteItems,
        hasNext: notes.length > capturedHistory.limit,
        nextCursor: noteLast
          ? { createdAt: noteLast.createdAt, id: noteLast.id }
          : capturedHistory.noteCursor
            ? { createdAt: capturedHistory.noteCursor.createdAt, id: capturedHistory.noteCursor.id }
            : null,
      },
      activity: {
        items: activityItems,
        hasNext: activity.length > capturedHistory.limit,
        nextCursor: activityLast
          ? { createdAt: activityLast.createdAt, id: activityLast.id }
          : capturedHistory.activityCursor
            ? { createdAt: capturedHistory.activityCursor.createdAt, id: capturedHistory.activityCursor.id }
            : null,
      },
    };
  } catch (error) {
    if (error instanceof NewcomerLimitError || error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

export type NewcomerDuplicateHint =
  | { kind: 'person_live'; id: number }
  | { kind: 'person_deleted'; id: number }
  | { kind: 'submission_open'; id: string; statusId: number };

export async function findNewcomerDuplicateHints(
  db: AppDb,
  user: SessionUser | null,
  input: { email: string | null; phone: string | null; excludeSubmissionId: string | null },
): Promise<NewcomerDuplicateHint[]> {
  assertPrivateAccess(user);
  const inputRow = plainRow(input, ['email', 'phone', 'excludeSubmissionId']);
  if (!inputRow || (inputRow.email !== null && typeof inputRow.email !== 'string')
    || (inputRow.phone !== null && typeof inputRow.phone !== 'string')
    || (inputRow.excludeSubmissionId !== null && typeof inputRow.excludeSubmissionId !== 'string')) {
    throw new NewcomerInvalidError();
  }
  let email: string | null = null;
  let phone: string | null = null;
  if (inputRow.email !== null) {
    const normalized = normalizeNewcomerEmail(inputRow.email);
    if (!normalized.ok || normalized.value !== inputRow.email) throw new NewcomerInvalidError();
    email = normalized.value;
  }
  if (inputRow.phone !== null) {
    const normalized = normalizeNewcomerPhone(inputRow.phone);
    if (!normalized.ok || normalized.value !== inputRow.phone) throw new NewcomerInvalidError();
    phone = normalized.value;
  }
  if (email === null && phone === null) throw new NewcomerInvalidError();
  if (inputRow.excludeSubmissionId !== null && !validUuid(inputRow.excludeSubmissionId)) throw new NewcomerInvalidError();
  const binds = [email, email, phone, phone];
  const normalizedPersonPhone = `('+' || replace(replace(replace(replace(replace(
    substr(trim(person.phone),2),' ',''),'(',''),')',''),'-',''),'.',''))`;
  try {
    const result = await db.prepare(`
      SELECT kind_order,kind,record_id,status_id FROM (
        SELECT 1 AS kind_order,'person_live' AS kind,CAST(person.id AS TEXT) AS record_id,
          CAST(NULL AS INTEGER) AS status_id
        FROM people person
        WHERE person.deleted_at IS NULL
          AND ((CAST(? AS TEXT) IS NOT NULL AND person.email=?)
            OR (CAST(? AS TEXT) IS NOT NULL AND substr(trim(person.phone),1,1)='+'
              AND ${normalizedPersonPhone}=?))
        UNION ALL
        SELECT 2 AS kind_order,'person_deleted' AS kind,CAST(person.id AS TEXT) AS record_id,
          CAST(NULL AS INTEGER) AS status_id
        FROM people person
        WHERE person.deleted_at IS NOT NULL
          AND ((CAST(? AS TEXT) IS NOT NULL AND person.email=?)
            OR (CAST(? AS TEXT) IS NOT NULL AND substr(trim(person.phone),1,1)='+'
              AND ${normalizedPersonPhone}=?))
        UNION ALL
        SELECT 3 AS kind_order,'submission_open' AS kind,CAST(submission.id AS TEXT) AS record_id,submission.status_id
        FROM newcomer_submissions submission
        JOIN newcomer_statuses status ON status.id=submission.status_id AND status.category='open'
        WHERE submission.deleted_at IS NULL AND (CAST(? AS TEXT) IS NULL OR submission.id<>?)
          AND ((CAST(? AS TEXT) IS NOT NULL AND submission.email=?)
            OR (CAST(? AS TEXT) IS NOT NULL AND submission.phone=?))
      ) hints
      ORDER BY kind_order,record_id
      LIMIT ${NEWCOMER_DB_LIMITS.duplicateHints}
    `).bind(
      ...binds,
      ...binds,
      inputRow.excludeSubmissionId, inputRow.excludeSubmissionId,
      ...binds,
    ).all<unknown>();
    // A contact can have any number of cards. People come first, so cards are left out before people.
    const decoded = resultRows(result, NEWCOMER_DB_LIMITS.duplicateHints).map((value) => {
      const row = plainRow(value, ['kind_order', 'kind', 'record_id', 'status_id']);
      const order = row ? integer(row.kind_order) : null;
      const recordId = row && typeof row.record_id === 'string' ? row.record_id : null;
      if (order === 1 && row?.kind === 'person_live') {
        const id = positiveTextId(recordId);
        if (recordId !== null && id !== null && row.status_id === null) {
          return { order, recordId, hint: { kind: 'person_live', id } as NewcomerDuplicateHint };
        }
      }
      if (order === 2 && row?.kind === 'person_deleted') {
        const id = positiveTextId(recordId);
        if (recordId !== null && id !== null && row.status_id === null) {
          return { order, recordId, hint: { kind: 'person_deleted', id } as NewcomerDuplicateHint };
        }
      }
      if (order === 3 && row?.kind === 'submission_open' && validUuid(recordId)) {
        const statusId = positiveId(row.status_id);
        if (statusId !== null) {
          return {
            order,
            recordId,
            hint: { kind: 'submission_open', id: recordId, statusId } as NewcomerDuplicateHint,
          };
        }
      }
      throw new NewcomerPersistenceError();
    });
    const identities = new Set<string>();
    let previous: { order: number; recordId: string } | null = null;
    for (const item of decoded) {
      const identity = `${item.hint.kind}:${item.recordId}`;
      if (identities.has(identity)
        || (previous && (item.order < previous.order
          || (item.order === previous.order && item.recordId <= previous.recordId)))) {
        throw new NewcomerPersistenceError();
      }
      identities.add(identity);
      previous = item;
    }
    return decoded.map((item) => item.hint);
  } catch (error) {
    if (error instanceof NewcomerLimitError || error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

function assertSuperAdmin(user: SessionUser | null): asserts user is SessionUser {
  if (!user?.isAdmin || !user.isSuperAdmin) throw new NewcomerForbiddenError();
}

function boundedSettingText(value: unknown, maximumBytes: number, nullable = false): string | null {
  if (value === null && nullable) return null;
  if (typeof value !== 'string') throw new NewcomerInvalidError();
  let normalized: string;
  try {
    normalized = value.normalize('NFC').trim();
  } catch {
    throw new NewcomerInvalidError();
  }
  if ((!nullable && normalized.length === 0) || normalized.includes('\0') || UTF8.encode(normalized).byteLength > maximumBytes) {
    throw new NewcomerInvalidError();
  }
  return normalized.length === 0 && nullable ? null : normalized;
}

function validSort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
}

function mutationRows(result: unknown, expected: number): unknown[] {
  const rows = resultRows(result, expected);
  if (rows.length !== expected) throw new NewcomerConflictError();
  return rows;
}

/** A write the database refused for a reason the caller can resolve by reloading. */
function databaseConflict(error: unknown): boolean {
  return isUniqueViolation(error)
    || isForeignKeyViolation(error)
    || isCheckViolation(error)
    // D1 marks every refused write, so NOT NULL and all triggers count there. On
    // Postgres only messages with these prefixes do: the trigger names, and also any
    // message that names a table starting with them.
    || databaseErrorMentions(error, 'SQLITE_CONSTRAINT', 'newcomer_status_', 'newcomer_field_');
}

function rethrowMutation(error: unknown): never {
  if (
    error instanceof NewcomerInvalidError
    || error instanceof NewcomerForbiddenError
    || error instanceof NewcomerLimitError
    || error instanceof NewcomerConflictError
    || error instanceof NewcomerPersistenceError
  ) throw error;
  if (databaseConflict(error)) throw new NewcomerConflictError();
  throw new NewcomerPersistenceError();
}

export interface NewcomerMutationRuntime {
  now: () => string;
  randomUUID: () => string;
}

const RUNTIME_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function defaultMutationRuntime(): NewcomerMutationRuntime {
  return {
    now: () => new Date().toISOString().slice(0, 19).replace('T', ' '),
    randomUUID: () => crypto.randomUUID(),
  };
}

function mutationRuntime(
  candidate: NewcomerMutationRuntime | undefined,
  idCount: number,
  forbiddenIds: readonly string[] = [],
): { now: string; ids: string[] } {
  const runtime = candidate ?? defaultMutationRuntime();
  const captured = plainRow(runtime, ['now', 'randomUUID']);
  if (!captured || typeof captured.now !== 'function' || typeof captured.randomUUID !== 'function') {
    throw new NewcomerPersistenceError();
  }
  try {
    const receiver = Object.freeze(Object.assign(Object.create(null) as NewcomerMutationRuntime, {
      now: captured.now,
      randomUUID: captured.randomUUID,
    }));
    const nowValue: unknown = Reflect.apply(captured.now, receiver, []);
    if (timestamp(nowValue) === null) throw new NewcomerPersistenceError();
    const ids: string[] = [];
    for (let index = 0; index < idCount; index += 1) {
      const value: unknown = Reflect.apply(captured.randomUUID, receiver, []);
      if (typeof value !== 'string' || !RUNTIME_UUID.test(value)
        || ids.includes(value) || forbiddenIds.includes(value)) {
        throw new NewcomerPersistenceError();
      }
      ids.push(value);
    }
    return { now: nowValue as string, ids };
  } catch (error) {
    if (error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

interface CapturedValidatedAnswer extends ValidatedNewcomerAnswer {
  bytes: number;
}

interface CapturedValidatedIntake extends Omit<ValidatedNewcomerIntake, 'answers'> {
  answers: CapturedValidatedAnswer[];
}

export interface CreateNewcomerSubmissionOptions {
  backend: SnapshotBackend;
  operationId: string;
  identitySourceRecordId?: number | null;
  linkedPersonId?: number | null;
}

export interface NewcomerMutationResult {
  version: number;
  operationId: string;
}

export interface CreateNewcomerSubmissionResult extends NewcomerMutationResult {
  id: string;
  version: 0;
}

export interface AddNewcomerNoteResult extends NewcomerMutationResult {
  noteId: string;
}

export interface CreateNewcomerVisitorResult extends NewcomerMutationResult {
  personId: number;
}

function safeValidatedIntake(value: unknown): CapturedValidatedIntake {
  const row = plainRow(value, [
    'name', 'email', 'phone', 'locale', 'visitDate', 'serviceTypeId', 'contactConsent', 'answers',
  ]);
  if (!row) throw new NewcomerInvalidError();
  const name = typeof row.name === 'string' ? boundedSettingText(row.name, 200) : null;
  if (!name || /[\x00-\x1f\x7f]/.test(name) || name !== row.name) throw new NewcomerInvalidError();
  let email: string | null = null;
  if (row.email !== null) {
    const normalized = normalizeNewcomerEmail(row.email);
    if (!normalized.ok || normalized.value !== row.email) throw new NewcomerInvalidError();
    email = normalized.value;
  }
  let phone: string | null = null;
  if (row.phone !== null) {
    const normalized = normalizeNewcomerPhone(row.phone);
    if (!normalized.ok || normalized.value !== row.phone) throw new NewcomerInvalidError();
    phone = normalized.value;
  }
  if (email === null && phone === null) throw new NewcomerInvalidError();
  if (!isSupportedLocale(row.locale)
    || typeof row.visitDate !== 'string' || !isValidDateStr(row.visitDate)
    || typeof row.contactConsent !== 'boolean') throw new NewcomerInvalidError();
  const serviceTypeId = row.serviceTypeId === null ? null : positiveId(row.serviceTypeId);
  if (row.serviceTypeId !== null && serviceTypeId === null) throw new NewcomerInvalidError();
  const candidates = capturedArray(row.answers, NEWCOMER_DB_LIMITS.answers);
  if (!candidates) throw new NewcomerInvalidError();
  const answers: CapturedValidatedAnswer[] = [];
  let previousFieldId = 7;
  let totalBytes = 0;
  for (const candidate of candidates) {
    const answer = plainRow(candidate, ['fieldId', 'value']);
    const fieldId = answer ? positiveId(answer.fieldId) : null;
    const answerValue = answer ? normalizedText(answer.value, 4_000) : null;
    if (fieldId === null || fieldId <= previousFieldId || answerValue === null || answerValue.length === 0) {
      throw new NewcomerInvalidError();
    }
    const answerBytes = UTF8.encode(answerValue).byteLength;
    totalBytes += answerBytes;
    if (totalBytes > 32 * 1024) throw new NewcomerInvalidError();
    answers.push({ fieldId, value: answerValue, bytes: answerBytes });
    previousFieldId = fieldId;
  }
  return {
    name,
    email,
    phone,
    locale: row.locale,
    visitDate: row.visitDate,
    serviceTypeId,
    contactConsent: row.contactConsent,
    answers,
  };
}

function mutationGuard(db: AppDb, predicate: string, values: unknown[]) {
  return db.prepare(`
    INSERT INTO newcomer_status_i18n (status_id,locale,label)
    SELECT 0,'en','guard' WHERE ${predicate}
  `).bind(...values);
}

function createAnswerPayloadCte(backend: SnapshotBackend, parameter: string): string {
  return backend === 'd1'
    ? `payload(field_id,value,bytes) AS (
      SELECT CAST(json_extract(item.value,'$.fieldId') AS INTEGER),
        CAST(json_extract(item.value,'$.value') AS TEXT),
        CAST(json_extract(item.value,'$.bytes') AS INTEGER)
      FROM json_each(${parameter}) item
    )`
    : `payload(field_id,value,bytes) AS (
      SELECT CAST(item.value->>'fieldId' AS INTEGER),item.value->>'value',
        CAST(item.value->>'bytes' AS INTEGER)
      FROM jsonb_array_elements(CAST(CAST(${parameter} AS TEXT) AS jsonb)) AS item(value)
    )`;
}

function createAnswerByteLength(backend: SnapshotBackend, expression: string): string {
  return backend === 'd1'
    ? `length(CAST(${expression} AS BLOB))`
    : `octet_length(${expression})`;
}

async function reconcileCreatedSubmission(
  db: AppDb,
  mode: 'public' | 'staff',
  actorPersonId: number | null,
  captured: CapturedValidatedIntake,
  backend: SnapshotBackend,
  operationId: string,
  answerPayload: string,
  identitySourceRecordId: number | null,
  linkedPersonId: number | null,
): Promise<ReconciledMutation<CreateNewcomerSubmissionResult>> {
  const payloadCte = createAnswerPayloadCte(backend, '?1');
  try {
    const value = await db.prepare(`
      WITH ${payloadCte}
      SELECT CASE WHEN submission.name=?3
          AND ((CAST(?4 AS TEXT) IS NULL AND submission.email IS NULL)
            OR submission.email=CAST(?4 AS TEXT))
          AND ((CAST(?5 AS TEXT) IS NULL AND submission.phone IS NULL)
            OR submission.phone=CAST(?5 AS TEXT))
          AND submission.locale=?6 AND submission.visit_date=?7
          AND ((CAST(?8 AS INTEGER) IS NULL AND submission.service_type_id IS NULL)
            OR submission.service_type_id=CAST(?8 AS INTEGER))
          AND submission.source=?9
          AND ((CAST(?12 AS INTEGER) IS NULL AND submission.identity_source_record_id IS NULL)
            OR submission.identity_source_record_id=CAST(?12 AS INTEGER))
          AND ((CAST(?13 AS INTEGER) IS NULL AND submission.linked_person_id IS NULL)
            OR submission.linked_person_id=CAST(?13 AS INTEGER))
          AND ((CAST(?10 AS INTEGER)=1 AND submission.contact_consent_at=submission.created_at)
            OR (CAST(?10 AS INTEGER)=0 AND submission.contact_consent_at IS NULL))
          AND (SELECT COUNT(*) FROM newcomer_activity activity
            WHERE activity.submission_id=submission.id AND ${actorPredicate('?11')}
              AND activity.kind='submission_created' AND activity.metadata_json='{}'
              AND activity.operation_id=?2 AND activity.result_version=0
              AND activity.created_at=submission.created_at)=1
          AND (SELECT COUNT(*) FROM payload)=(
            SELECT COUNT(*) FROM newcomer_answers answer
            WHERE answer.submission_id=submission.id)
          AND NOT EXISTS (
            SELECT 1 FROM payload WHERE NOT EXISTS (
              SELECT 1 FROM newcomer_answers answer
              WHERE answer.submission_id=submission.id AND answer.field_id=payload.field_id
                AND answer.value=payload.value))
          AND NOT EXISTS (
            SELECT 1 FROM newcomer_answers answer
            WHERE answer.submission_id=submission.id AND NOT EXISTS (
              SELECT 1 FROM payload WHERE payload.field_id=answer.field_id
                AND payload.value=answer.value))
          THEN 1 ELSE 0 END AS proof
      FROM newcomer_submissions submission WHERE submission.id=?2
    `).bind(
      answerPayload, operationId, captured.name, captured.email, captured.phone,
      captured.locale, captured.visitDate, captured.serviceTypeId, mode,
      captured.contactConsent ? 1 : 0, actorPersonId, identitySourceRecordId, linkedPersonId,
    ).first<unknown>();
    if (value === null) return { status: 'absent' };
    const row = plainRow(value, ['proof']);
    const proof = row ? bool(row.proof) : null;
    if (!row || proof === null) return { status: 'unknown' };
    if (!proof) return { status: 'mismatch' };
    return { status: 'applied', value: { id: operationId, version: 0, operationId } };
  } catch {
    return { status: 'unknown' };
  }
}

export async function createNewcomerSubmission(
  db: AppDb,
  user: SessionUser | null,
  mode: 'public' | 'staff',
  input: ValidatedNewcomerIntake,
  options: CreateNewcomerSubmissionOptions,
  runtime?: NewcomerMutationRuntime,
): Promise<CreateNewcomerSubmissionResult> {
  if (mode !== 'public' && mode !== 'staff') throw new NewcomerInvalidError();
  if (mode === 'staff') assertPrivateAccess(user);
  const captured = safeValidatedIntake(input);
  if (mode === 'public' && !captured.contactConsent) throw new NewcomerInvalidError();
  const capturedOptions = plainOptionalRow(options,
    ['backend', 'operationId', 'identitySourceRecordId', 'linkedPersonId'], ['backend', 'operationId']);
  const backend = capturedOptions?.backend === 'd1' || capturedOptions?.backend === 'supabase'
    ? capturedOptions.backend : null;
  const operationId = capturedOptions && typeof capturedOptions.operationId === 'string'
    && RUNTIME_UUID.test(capturedOptions.operationId) ? capturedOptions.operationId : null;
  if (!backend || !operationId) throw new NewcomerInvalidError();
  const sourceValue = capturedOptions?.identitySourceRecordId == null ? null : integer(capturedOptions.identitySourceRecordId);
  const personValue = capturedOptions?.linkedPersonId == null ? null : integer(capturedOptions.linkedPersonId);
  const identitySourceRecordId = sourceValue !== null && sourceValue > 0 ? sourceValue : null;
  const linkedPersonId = personValue !== null && personValue > 0 ? personValue : null;
  if ((capturedOptions?.identitySourceRecordId != null && identitySourceRecordId === null)
    || (capturedOptions?.linkedPersonId != null && linkedPersonId === null)
    || ((identitySourceRecordId === null) !== (linkedPersonId === null))) throw new NewcomerInvalidError();
  const generated = mutationRuntime(runtime, 1, [operationId]);
  const [activityId] = generated.ids;
  const submissionId = operationId;
  const actorPersonId = mode === 'staff' ? user!.id : null;
  const consentAt = captured.contactConsent ? generated.now : null;
  const answerPayload = JSON.stringify(captured.answers.map((answer) => ({
    fieldId: answer.fieldId,
    value: answer.value,
    bytes: answer.bytes,
  })));
  if (UTF8.encode(answerPayload).byteLength > 40 * 1024) throw new NewcomerInvalidError();
  const answerPayloadCte = createAnswerPayloadCte(backend, '?1');
  const payloadByteLength = createAnswerByteLength(backend, 'payload.value');
  let dispatched = false;
  try {
    const statements = [
      // All Task 3 field configuration writes take this same row mutex. It closes
      // the READ COMMITTED phantom window while required/active/options are rechecked.
      db.prepare('UPDATE newcomer_fields SET sort=sort WHERE id=1 RETURNING id'),
      // Updating an initial status must first update the current initial row, so
      // this lock makes selecting the initial status stable for the whole batch.
      db.prepare(`UPDATE newcomer_statuses SET sort=sort
        WHERE active=1 AND category='open' AND is_initial=1 RETURNING id`),
      db.prepare(`UPDATE service_types SET sort=sort
        WHERE id=? AND deleted_at IS NULL RETURNING id`).bind(captured.serviceTypeId),
      db.prepare(`
      INSERT INTO newcomer_submissions (
        id,name,email,phone,locale,visit_date,service_type_id,contact_consent_at,source,
        status_id,version,last_mutation_id,created_at,updated_at,identity_source_record_id,linked_person_id
      )
      SELECT ?1,?2,?3,?4,?5,?6,CAST(?7 AS INTEGER),?8,?9,status.id,0,NULL,?10,?10,?11,?12
      FROM newcomer_statuses status
      WHERE status.active=1 AND status.category='open' AND status.is_initial=1
        AND (CAST(?7 AS INTEGER) IS NULL OR EXISTS (
          SELECT 1 FROM service_types service
          WHERE service.id=CAST(?7 AS INTEGER) AND service.deleted_at IS NULL
        ))
      `).bind(
        submissionId, captured.name, captured.email, captured.phone, captured.locale,
        captured.visitDate, captured.serviceTypeId, consentAt, mode, generated.now,
        identitySourceRecordId, linkedPersonId,
      ),
      db.prepare(`
      WITH ${answerPayloadCte}
      INSERT INTO newcomer_answers (submission_id,field_id,value)
      SELECT submission.id,field.id,payload.value
      FROM payload
      JOIN newcomer_submissions submission ON submission.id=?2
      JOIN newcomer_fields field ON field.id=payload.field_id AND field.id>7 AND field.active=1
      WHERE payload.bytes=${payloadByteLength} AND (
        (field.type='text' AND payload.bytes<=500) OR
        (field.type='textarea' AND payload.bytes<=4000) OR
        (field.type='select' AND EXISTS (
          SELECT 1 FROM newcomer_field_options option
          WHERE option.field_id=field.id AND option.value=payload.value AND option.active=1
        )) OR
        (field.type='checkbox' AND payload.value IN ('true','false'))
      )
      `).bind(answerPayload, submissionId),
      db.prepare(`
      INSERT INTO newcomer_activity
        (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
      SELECT ?1,submission.id,?2,'submission_created','{}',?3,0,?4
      FROM newcomer_submissions submission WHERE submission.id=?5
      `).bind(activityId, actorPersonId, operationId, generated.now, submissionId),
      db.prepare(`
      WITH ${answerPayloadCte}
      INSERT INTO newcomer_status_i18n (status_id,locale,label)
      SELECT 0,'en','guard' WHERE
      NOT EXISTS (
        SELECT 1 FROM newcomer_submissions submission
        JOIN newcomer_statuses status ON status.id=submission.status_id
        WHERE submission.id=?2 AND submission.deleted_at IS NULL AND submission.version=0
          AND submission.last_mutation_id IS NULL
          AND status.active=1 AND status.category='open' AND status.is_initial=1
          AND (CAST(?3 AS INTEGER) IS NULL OR EXISTS (
            SELECT 1 FROM service_types service
            WHERE service.id=CAST(?3 AS INTEGER) AND service.deleted_at IS NULL
          ))
      ) OR
      (SELECT COUNT(*) FROM payload)>100 OR
      (SELECT COUNT(*) FROM payload)<>(SELECT COUNT(DISTINCT field_id) FROM payload) OR
      (SELECT COUNT(*) FROM newcomer_answers WHERE submission_id=?2)
        <>(SELECT COUNT(*) FROM payload) OR
      EXISTS (
        SELECT 1 FROM newcomer_fields field
        WHERE field.id>7 AND field.active=1 AND field.required=1
          AND NOT EXISTS (
            SELECT 1 FROM newcomer_answers answer
            WHERE answer.submission_id=?2 AND answer.field_id=field.id
          )
      ) OR
      EXISTS (
        SELECT 1 FROM payload
        LEFT JOIN newcomer_fields field ON field.id=payload.field_id
        WHERE field.id IS NULL OR field.id<=7 OR field.active<>1
          OR payload.bytes<>${payloadByteLength} OR NOT (
          (field.type='text' AND payload.bytes<=500) OR
          (field.type='textarea' AND payload.bytes<=4000) OR
          (field.type='select' AND EXISTS (
            SELECT 1 FROM newcomer_field_options option
            WHERE option.field_id=field.id AND option.value=payload.value AND option.active=1
          )) OR
          (field.type='checkbox' AND payload.value IN ('true','false'))
        )
      ) OR
      EXISTS (
        SELECT 1 FROM payload WHERE NOT EXISTS (
          SELECT 1 FROM newcomer_answers answer
          WHERE answer.submission_id=?2 AND answer.field_id=payload.field_id
            AND answer.value=payload.value
        )
      ) OR
      EXISTS (
        SELECT 1 FROM newcomer_answers answer
        WHERE answer.submission_id=?2 AND NOT EXISTS (
          SELECT 1 FROM payload WHERE payload.field_id=answer.field_id
            AND payload.value=answer.value
        )
      ) OR
      NOT EXISTS (
        SELECT 1 FROM newcomer_activity
        WHERE id=?4 AND submission_id=?2
          AND ${actorPredicate('?5')}
          AND kind='submission_created' AND metadata_json='{}' AND created_at=?6
          AND operation_id=?7 AND result_version=0
      )
      `).bind(
        answerPayload, submissionId, captured.serviceTypeId,
        activityId, actorPersonId, generated.now, operationId,
      ),
    ];
    dispatched = true;
    const results = batchResults(await db.batch(statements), statements.length);
    for (const result of results) resultRows(result, 101);
    return { id: submissionId, version: 0, operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileCreatedSubmission(
      db, mode, actorPersonId, captured, backend, operationId, answerPayload,
      identitySourceRecordId, linkedPersonId,
    );
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(operationId);
    if (databaseConflict(error)) throw new NewcomerConflictError();
    throw new NewcomerPersistenceError();
  }
}

interface CapturedCas {
  submissionId: string;
  expectedVersion: number;
  operationId: string;
}

function capturedCas(row: DataRow | null): CapturedCas {
  const submissionId = row && validUuid(row.submissionId) ? row.submissionId : null;
  const expectedVersion = row ? integer(row.expectedVersion) : null;
  const operationId = row && typeof row.operationId === 'string' && RUNTIME_UUID.test(row.operationId)
    ? row.operationId : null;
  if (!submissionId || expectedVersion === null || expectedVersion < 0 || expectedVersion >= 2_147_483_647) {
    throw new NewcomerInvalidError();
  }
  if (!operationId) throw new NewcomerInvalidError();
  return { submissionId, expectedVersion, operationId };
}

export type NewcomerMutationReconciliation =
  | { status: 'applied'; version: number }
  | { status: 'not_applied' }
  | { status: 'unknown' };

interface ActivityReceipt {
  kind: NewcomerActivityKind;
  actorPersonId: number | null;
  metadata: Record<string, string | number>;
  resultVersion: number;
  createdAt: string;
}

type ActivityReceiptRead =
  | { status: 'present'; receipt: ActivityReceipt }
  | { status: 'absent' }
  | { status: 'unknown' };

async function readActivityReceipt(
  db: AppDb,
  submissionId: string,
  operationId: string,
): Promise<ActivityReceiptRead> {
  try {
    const result = await db.prepare(`
      SELECT kind,actor_person_id,metadata_json,result_version,created_at
      FROM newcomer_activity
      WHERE submission_id=?1 AND operation_id=?2
      LIMIT 2
    `).bind(submissionId, operationId).all<unknown>();
    const rows = resultRows(result, 2);
    if (rows.length === 0) return { status: 'absent' };
    if (rows.length !== 1) return { status: 'unknown' };
    const row = plainRow(rows[0], [
      'kind', 'actor_person_id', 'metadata_json', 'result_version', 'created_at',
    ]);
    const kind = row && isActivityKind(row.kind) ? row.kind : null;
    const actorPersonId = row?.actor_person_id === null ? null : positiveId(row?.actor_person_id);
    const resultVersion = row ? integer(row.result_version) : null;
    const createdAt = row ? timestamp(row.created_at) : null;
    const metadata = row && kind ? decodeNewcomerActivityMetadata(kind, row.metadata_json) : null;
    if (!row || !kind || (row.actor_person_id !== null && actorPersonId === null)
      || resultVersion === null || resultVersion < 0 || !createdAt || !metadata) {
      return { status: 'unknown' };
    }
    return { status: 'present', receipt: { kind, actorPersonId, metadata, resultVersion, createdAt } };
  } catch {
    return { status: 'unknown' };
  }
}

export async function reconcileNewcomerMutation(
  db: AppDb,
  user: SessionUser | null,
  input: { submissionId: string; operationId: string },
): Promise<NewcomerMutationReconciliation> {
  assertPrivateAccess(user);
  const row = plainRow(input, ['submissionId', 'operationId']);
  const submissionId = row && validUuid(row.submissionId) ? row.submissionId : null;
  const operationId = row && typeof row.operationId === 'string' && RUNTIME_UUID.test(row.operationId)
    ? row.operationId : null;
  if (!submissionId || !operationId) throw new NewcomerInvalidError();
  const receipt = await readActivityReceipt(db, submissionId, operationId);
  if (receipt.status === 'unknown') return { status: 'unknown' };
  return receipt.status === 'present'
    ? { status: 'applied', version: receipt.receipt.resultVersion }
    : { status: 'not_applied' };
}

type ReconciledMutation<T> =
  | { status: 'applied'; value: T }
  | { status: 'absent' }
  | { status: 'mismatch' }
  | { status: 'unknown' };

async function reconcileAssignment(
  db: AppDb,
  user: SessionUser,
  captured: CapturedCas,
  target: number | null,
): Promise<ReconciledMutation<{ version: number; operationId: string }>> {
  const read = await readActivityReceipt(db, captured.submissionId, captured.operationId);
  if (read.status !== 'present') return read.status === 'unknown' ? read : { status: 'absent' };
  const { receipt } = read;
  const keys = Object.keys(receipt.metadata);
  const from = receipt.metadata.from_assignee_person_id;
  const to = receipt.metadata.to_assignee_person_id;
  const semanticMatch = target === null
    ? keys.length === 1 && typeof from === 'number' && to === undefined
    : (keys.length === 1 || keys.length === 2) && to === target
      && (from === undefined || (typeof from === 'number' && from !== target));
  if (receipt.kind !== 'assigned' || receipt.actorPersonId !== user.id
    || receipt.resultVersion !== captured.expectedVersion + 1 || !semanticMatch) {
    return { status: 'mismatch' };
  }
  return { status: 'applied', value: { version: receipt.resultVersion, operationId: captured.operationId } };
}

async function reconcileStatus(
  db: AppDb,
  user: SessionUser,
  captured: CapturedCas,
  statusId: number,
): Promise<ReconciledMutation<{ version: number; operationId: string }>> {
  const read = await readActivityReceipt(db, captured.submissionId, captured.operationId);
  if (read.status !== 'present') return read.status === 'unknown' ? read : { status: 'absent' };
  const { receipt } = read;
  if (receipt.kind !== 'status_changed' || receipt.actorPersonId !== user.id
    || receipt.resultVersion !== captured.expectedVersion + 1
    || receipt.metadata.to_status_id !== statusId
    || typeof receipt.metadata.from_status_id !== 'number'
    || receipt.metadata.from_status_id === statusId) return { status: 'mismatch' };
  return { status: 'applied', value: { version: receipt.resultVersion, operationId: captured.operationId } };
}

async function reconcileFollowUp(
  db: AppDb,
  user: SessionUser,
  captured: CapturedCas,
  followUpDate: string | null,
  metadata: string,
): Promise<ReconciledMutation<{ version: number; operationId: string }>> {
  const read = await readActivityReceipt(db, captured.submissionId, captured.operationId);
  if (read.status !== 'present') return read.status === 'unknown' ? read : { status: 'absent' };
  const { receipt } = read;
  const expected = followUpDate === null ? Object.create(null) : { follow_up_date: followUpDate };
  const semanticMatch = JSON.stringify(receipt.metadata) === JSON.stringify(expected)
    && metadata === (followUpDate === null ? '{}' : JSON.stringify(expected));
  if (receipt.kind !== 'follow_up_scheduled' || receipt.actorPersonId !== user.id
    || receipt.resultVersion !== captured.expectedVersion + 1 || !semanticMatch) {
    return { status: 'mismatch' };
  }
  return { status: 'applied', value: { version: receipt.resultVersion, operationId: captured.operationId } };
}

async function reconcileNote(
  db: AppDb,
  user: SessionUser,
  captured: CapturedCas,
  body: string,
): Promise<ReconciledMutation<{ version: number; noteId: string; operationId: string }>> {
  const read = await readActivityReceipt(db, captured.submissionId, captured.operationId);
  if (read.status !== 'present') return read.status === 'unknown' ? read : { status: 'absent' };
  const { receipt } = read;
  if (receipt.kind !== 'note_added' || receipt.actorPersonId !== user.id
    || receipt.resultVersion !== captured.expectedVersion + 1
    || receipt.metadata.note_id !== captured.operationId) return { status: 'mismatch' };
  try {
    const value = await db.prepare(`SELECT author_person_id,body,created_at
      FROM newcomer_notes WHERE id=?1 AND submission_id=?2`)
      .bind(captured.operationId, captured.submissionId).first<unknown>();
    if (value === null) return { status: 'mismatch' };
    const row = plainRow(value, ['author_person_id', 'body', 'created_at']);
    if (!row || positiveId(row.author_person_id) === null || timestamp(row.created_at) === null
      || typeof row.body !== 'string') return { status: 'unknown' };
    if (row.author_person_id !== user.id || row.body !== body || row.created_at !== receipt.createdAt) {
      return { status: 'mismatch' };
    }
    return { status: 'applied', value: {
      version: receipt.resultVersion, noteId: captured.operationId, operationId: captured.operationId,
    } };
  } catch {
    return { status: 'unknown' };
  }
}

async function reconcileLink(
  db: AppDb,
  user: SessionUser,
  captured: CapturedCas,
  personId: number,
  metadata: string,
): Promise<ReconciledMutation<{ version: number; operationId: string }>> {
  const read = await readActivityReceipt(db, captured.submissionId, captured.operationId);
  if (read.status !== 'present') return read.status === 'unknown' ? read : { status: 'absent' };
  const { receipt } = read;
  if (receipt.kind !== 'person_linked' || receipt.actorPersonId !== user.id
    || receipt.resultVersion !== captured.expectedVersion + 1
    || receipt.metadata.person_id !== personId
    || metadata !== JSON.stringify({ person_id: personId })) return { status: 'mismatch' };
  return { status: 'applied', value: { version: receipt.resultVersion, operationId: captured.operationId } };
}

async function reconcileVisitor(
  db: AppDb,
  user: SessionUser,
  captured: CapturedCas,
): Promise<ReconciledMutation<{ version: number; personId: number; operationId: string }>> {
  const read = await readActivityReceipt(db, captured.submissionId, captured.operationId);
  if (read.status !== 'present') return read.status === 'unknown' ? read : { status: 'absent' };
  const { receipt } = read;
  const personId = positiveId(receipt.metadata.person_id);
  if (receipt.kind !== 'visitor_created' || receipt.actorPersonId !== user.id
    || receipt.resultVersion !== captured.expectedVersion + 1 || personId === null) {
    return { status: 'mismatch' };
  }
  try {
    const value = await db.prepare(`
      SELECT CASE WHEN person.id IS NOT NULL AND person.first_name='' AND person.last_name=''
          AND person.display_name=submission.name AND person.email=submission.email
          AND ((person.phone IS NULL AND submission.phone IS NULL) OR person.phone=submission.phone)
          AND person.avatar_url IS NULL AND person.role='member' AND person.active=1
          AND person.session_epoch=0 AND person.lang=submission.locale AND person.deleted_at IS NULL
          AND person.birthday IS NULL AND person.address IS NULL
          AND person.joined_on IS NULL AND person.stripe_customer_id IS NULL
          AND person.pending_email IS NULL AND person.role='member' AND person.finance=0
          AND person.super_admin=0 AND person.admin_areas='' AND person.membership_status='visitor'
          AND person.calendar_token IS NULL AND person.created_at=?3 AND person.updated_at=?3
          THEN 1 ELSE 0 END AS proof
      FROM newcomer_submissions submission
      LEFT JOIN people person ON person.id=?2
      WHERE submission.id=?1
    `).bind(captured.submissionId, personId, receipt.createdAt).first<unknown>();
    if (value === null) return { status: 'mismatch' };
    const row = plainRow(value, ['proof']);
    const proof = row ? bool(row.proof) : null;
    if (!row || proof === null) return { status: 'unknown' };
    if (!proof) return { status: 'mismatch' };
    return { status: 'applied', value: {
      version: receipt.resultVersion, personId, operationId: captured.operationId,
    } };
  } catch {
    return { status: 'unknown' };
  }
}

function casClaim(
  db: AppDb,
  captured: CapturedCas,
  mutationId: string,
  now: string,
) {
  return db.prepare(`
    UPDATE newcomer_submissions
    SET version=version+1,last_mutation_id=?1,updated_at=?2
    WHERE id=?3 AND version=?4 AND deleted_at IS NULL
    RETURNING version
  `).bind(mutationId, now, captured.submissionId, captured.expectedVersion);
}

// No WHERE inside a SET list here or below: campusScope.ts adds the campus to the first WHERE
// after SET, which has to be the one of the UPDATE itself.
function statusCasClaim(
  db: AppDb,
  captured: CapturedCas,
  mutationId: string,
  now: string,
  statusId: number,
) {
  return db.prepare(`
    UPDATE newcomer_submissions
    SET version=version+1,last_mutation_id=CASE
      WHEN closed_at IS NOT NULL
        AND status_id IN (SELECT CASE WHEN category='closed' THEN id END FROM newcomer_statuses)
        AND ?5 IN (SELECT CASE WHEN category='closed' AND active=1 THEN id END FROM newcomer_statuses)
      THEN ?1 || '|' || closed_at
      ELSE ?1
    END,updated_at=?2
    WHERE id=?3 AND version=?4 AND deleted_at IS NULL
    RETURNING version
  `).bind(mutationId, now, captured.submissionId, captured.expectedVersion, statusId);
}

function statusClaimPredicate(alias: string, parameter: string): string {
  return `(${alias}.last_mutation_id=${parameter} OR
    (substr(${alias}.last_mutation_id,1,37)=${parameter} || '|'
      AND length(${alias}.last_mutation_id)=56))`;
}

function finalizeClaim(
  db: AppDb,
  captured: CapturedCas,
  claimId: string,
  preserveStatusCarrier = false,
) {
  // The first CAS writes this attempt's server-only activity UUID as a
  // transaction-local claim marker. A retry of the same caller operation ID
  // therefore cannot satisfy any downstream write after its CAS matched zero
  // rows. This finalizer intentionally precedes the final transaction guard:
  // the guard proves both the persisted caller carrier and its exact activity
  // receipt, and a guard failure rolls this UPDATE back with the whole batch.
  return db.prepare(`
    UPDATE newcomer_submissions SET last_mutation_id=${preserveStatusCarrier
      ? `CASE WHEN substr(last_mutation_id,1,37)=?1 || '|' AND length(last_mutation_id)=56
          THEN ?2 || substr(last_mutation_id,37) ELSE ?2 END`
      : '?2'}
    WHERE id=?3 AND version=?4 AND ${statusClaimPredicate('newcomer_submissions', '?1')}
    RETURNING version
  `).bind(claimId, captured.operationId, captured.submissionId, captured.expectedVersion + 1);
}

/** Whether `person` may work on the card: the grant counts in the campus of the card. */
function mayFollowUp(submissionParameter: string): string {
  return `
  person.active=1 AND person.deleted_at IS NULL AND (
    (person.role='admin' AND person.super_admin=1) OR EXISTS (
      SELECT 1 FROM newcomer_submissions card
      JOIN campus_memberships membership ON membership.campus_id=card.campus_id
      WHERE card.id=${submissionParameter} AND membership.person_id=person.id AND membership.active=1
        AND (',' || membership.admin_areas || ',') LIKE '%,newcomers,%'
    )
  )
`;
}

function actorPredicate(parameter: string): string {
  const typed = `CAST(${parameter} AS INTEGER)`;
  return `((${typed} IS NULL AND actor_person_id IS NULL)
    OR (${typed} IS NOT NULL AND actor_person_id=${typed}))`;
}

async function executeMutationBatch(db: AppDb, statements: ReturnType<AppDb['prepare']>[]): Promise<void> {
  const results = batchResults(await db.batch(statements), statements.length);
  for (const result of results) resultRows(result, 101);
}

export interface AssignNewcomerInput {
  submissionId: string;
  expectedVersion: number;
  assigneePersonId: number | null;
  operationId: string;
}

export async function assignNewcomer(
  db: AppDb,
  user: SessionUser | null,
  input: AssignNewcomerInput,
  runtime?: NewcomerMutationRuntime,
): Promise<NewcomerMutationResult> {
  assertPrivateAccess(user);
  const row = plainRow(input, ['submissionId', 'expectedVersion', 'assigneePersonId', 'operationId']);
  const captured = capturedCas(row);
  const target = row?.assigneePersonId === null ? null : positiveId(row?.assigneePersonId);
  if (row?.assigneePersonId !== null && target === null) throw new NewcomerInvalidError();
  const generated = mutationRuntime(runtime, 1, [captured.operationId]);
  const [activityId] = generated.ids;
  const mutationId = activityId;
  const changed = (parameter: string) => `(
    (CAST(${parameter} AS INTEGER) IS NULL AND submission.assignee_person_id IS NOT NULL) OR
    (CAST(${parameter} AS INTEGER) IS NOT NULL AND (submission.assignee_person_id IS NULL
      OR submission.assignee_person_id<>CAST(${parameter} AS INTEGER)))
  )`;
  let dispatched = false;
  try {
    const statements = [
      casClaim(db, captured, mutationId, generated.now),
      db.prepare(`
        UPDATE people AS person SET updated_at=person.updated_at
        WHERE person.id=CAST(?1 AS INTEGER) AND CAST(?1 AS INTEGER) IS NOT NULL
          AND ${mayFollowUp('?2')}
          AND EXISTS (
            SELECT 1 FROM newcomer_submissions submission
            WHERE submission.id=?2 AND submission.last_mutation_id=?3
          )
        RETURNING id
      `).bind(target, captured.submissionId, mutationId),
      db.prepare(`
        INSERT INTO newcomer_activity
          (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
        SELECT ?1,submission.id,?2,'assigned',
          CASE
            WHEN submission.assignee_person_id IS NULL
              THEN '{"to_assignee_person_id":' || CAST(CAST(?3 AS INTEGER) AS TEXT) || '}'
            WHEN CAST(?3 AS INTEGER) IS NULL
              THEN '{"from_assignee_person_id":' || CAST(submission.assignee_person_id AS TEXT) || '}'
            ELSE '{"from_assignee_person_id":' || CAST(submission.assignee_person_id AS TEXT)
              || ',"to_assignee_person_id":' || CAST(CAST(?3 AS INTEGER) AS TEXT) || '}'
          END,?4,?5,?6
        FROM newcomer_submissions submission
        WHERE submission.id=?7 AND submission.last_mutation_id=?8 AND ${changed('?3')}
          AND (CAST(?3 AS INTEGER) IS NULL OR EXISTS (
            SELECT 1 FROM people person WHERE person.id=CAST(?3 AS INTEGER)
              AND ${mayFollowUp('?7')}
          ))
      `).bind(
        activityId, user.id, target, captured.operationId, captured.expectedVersion + 1,
        generated.now, captured.submissionId, mutationId,
      ),
      db.prepare(`
        UPDATE newcomer_submissions AS submission SET assignee_person_id=CAST(?1 AS INTEGER)
        WHERE submission.id=?2 AND submission.last_mutation_id=?3 AND ${changed('?1')}
          AND (CAST(?1 AS INTEGER) IS NULL OR EXISTS (
            SELECT 1 FROM people person WHERE person.id=CAST(?1 AS INTEGER)
              AND ${mayFollowUp('?2')}
          ))
          AND EXISTS (
            SELECT 1 FROM newcomer_activity activity
            WHERE activity.id=?4 AND activity.submission_id=submission.id
              AND activity.actor_person_id=?5 AND activity.kind='assigned'
              AND activity.metadata_json=CASE
                WHEN submission.assignee_person_id IS NULL
                  THEN '{"to_assignee_person_id":'
                    || CAST(CAST(?1 AS INTEGER) AS TEXT) || '}'
                WHEN CAST(?1 AS INTEGER) IS NULL
                  THEN '{"from_assignee_person_id":'
                    || CAST(submission.assignee_person_id AS TEXT) || '}'
                ELSE '{"from_assignee_person_id":'
                  || CAST(submission.assignee_person_id AS TEXT)
                  || ',"to_assignee_person_id":'
                  || CAST(CAST(?1 AS INTEGER) AS TEXT) || '}'
              END
              AND activity.created_at=?6
              AND activity.operation_id=?7 AND activity.result_version=?8
          )
      `).bind(
        target, captured.submissionId, mutationId, activityId, user.id, generated.now,
        captured.operationId, captured.expectedVersion + 1,
      ),
      // Waits for a grant that is being taken away; the check below reads it again.
      db.prepare(`
        UPDATE campus_memberships AS membership SET updated_at=membership.updated_at
        WHERE membership.person_id=CAST(?1 AS INTEGER) AND membership.campus_id=(
          SELECT card.campus_id FROM newcomer_submissions card WHERE card.id=?2
        )
      `).bind(target, captured.submissionId),
      finalizeClaim(db, captured, mutationId),
      mutationGuard(db, `
        NOT EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          WHERE submission.id=?1 AND submission.last_mutation_id=?2
            AND submission.version=?3
            AND ((CAST(?4 AS INTEGER) IS NULL AND submission.assignee_person_id IS NULL)
              OR (CAST(?4 AS INTEGER) IS NOT NULL
                AND submission.assignee_person_id=CAST(?4 AS INTEGER)))
            AND (CAST(?4 AS INTEGER) IS NULL OR EXISTS (
              SELECT 1 FROM people person
              WHERE person.id=CAST(?4 AS INTEGER) AND ${mayFollowUp('?1')}
            ))
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_activity
          WHERE id=?5 AND submission_id=?1 AND ${actorPredicate('?6')}
            AND kind='assigned' AND created_at=?7
            AND operation_id=?8 AND result_version=?3 AND (
              (CAST(?4 AS INTEGER) IS NULL
                AND metadata_json LIKE '{"from_assignee_person_id":%}'
                AND metadata_json NOT LIKE '%,%') OR
              (CAST(?4 AS INTEGER) IS NOT NULL AND (
                metadata_json='{"to_assignee_person_id":'
                  || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}' OR
                (metadata_json LIKE '{"from_assignee_person_id":%' -- two parts: D1 refuses a pattern over 50 bytes
                  AND metadata_json LIKE '%,"to_assignee_person_id":' || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}'
                  AND metadata_json<>'{"from_assignee_person_id":'
                    || CAST(CAST(?4 AS INTEGER) AS TEXT) || ',"to_assignee_person_id":'
                    || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}')
              ))
            )
        ) OR
        (SELECT COUNT(*) FROM newcomer_activity WHERE id=?5)<>1
      `, [
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, target,
        activityId, user.id, generated.now, captured.operationId,
      ]),
    ];
    dispatched = true;
    await executeMutationBatch(db, statements);
    return { version: captured.expectedVersion + 1, operationId: captured.operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileAssignment(db, user, captured, target);
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(captured.operationId);
    if (databaseConflict(error)) throw new NewcomerConflictError();
    throw new NewcomerPersistenceError();
  }
}

export interface ChangeNewcomerStatusInput {
  submissionId: string;
  expectedVersion: number;
  statusId: number;
  operationId: string;
}

export async function changeNewcomerStatus(
  db: AppDb,
  user: SessionUser | null,
  input: ChangeNewcomerStatusInput,
  runtime?: NewcomerMutationRuntime,
): Promise<NewcomerMutationResult> {
  assertPrivateAccess(user);
  const row = plainRow(input, ['submissionId', 'expectedVersion', 'statusId', 'operationId']);
  const captured = capturedCas(row);
  const statusId = positiveId(row?.statusId);
  if (statusId === null) throw new NewcomerInvalidError();
  const generated = mutationRuntime(runtime, 1, [captured.operationId]);
  const [activityId] = generated.ids;
  const mutationId = activityId;
  let dispatched = false;
  try {
    const statements = [
      statusCasClaim(db, captured, mutationId, generated.now, statusId),
      db.prepare(`
        UPDATE newcomer_statuses AS status SET sort=status.sort
        WHERE status.id=?1 AND status.active=1 AND EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          WHERE submission.id=?2 AND ${statusClaimPredicate('submission', '?3')}
        )
        RETURNING id
      `).bind(statusId, captured.submissionId, mutationId),
      db.prepare(`
        INSERT INTO newcomer_activity
          (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
        SELECT ?1,submission.id,?2,'status_changed',
          '{"from_status_id":' || CAST(submission.status_id AS TEXT)
            || ',"to_status_id":' || CAST(CAST(?3 AS INTEGER) AS TEXT) || '}',?4,?5,?6
        FROM newcomer_submissions submission
        JOIN newcomer_statuses old_status ON old_status.id=submission.status_id
        JOIN newcomer_statuses target_status ON target_status.id=?3 AND target_status.active=1
        WHERE submission.id=?7 AND submission.status_id<>?3
          AND ((old_status.category='closed' AND target_status.category='closed'
              AND submission.closed_at IS NOT NULL
              AND submission.last_mutation_id=?8 || '|' || submission.closed_at)
            OR ((old_status.category<>'closed' OR target_status.category<>'closed')
              AND submission.last_mutation_id=?8))
      `).bind(
        activityId, user.id, statusId, captured.operationId, captured.expectedVersion + 1,
        generated.now, captured.submissionId, mutationId,
      ),
      db.prepare(`
        UPDATE newcomer_submissions AS submission SET
          status_id=?1,
          closed_at=CASE
            WHEN ?1 IN (SELECT CASE WHEN category='open' THEN id END FROM newcomer_statuses) THEN NULL
            WHEN submission.status_id IN (SELECT CASE WHEN category='open' THEN id END FROM newcomer_statuses) THEN ?2
            ELSE submission.closed_at
          END
        WHERE submission.id=?3 AND ${statusClaimPredicate('submission', '?4')}
          AND submission.status_id<>?1
          AND EXISTS (SELECT 1 FROM newcomer_statuses status WHERE status.id=?1 AND status.active=1)
          AND EXISTS (
            SELECT 1 FROM newcomer_statuses old_status
            JOIN newcomer_statuses target_status ON target_status.id=?1 AND target_status.active=1
            WHERE old_status.id=submission.status_id
              AND ((old_status.category='open' AND submission.closed_at IS NULL)
                OR (old_status.category='closed' AND submission.closed_at IS NOT NULL))
              AND ((old_status.category='closed' AND target_status.category='closed'
                  AND submission.last_mutation_id=?4 || '|' || submission.closed_at)
                OR ((old_status.category<>'closed' OR target_status.category<>'closed')
                  AND submission.last_mutation_id=?4))
          )
          AND EXISTS (
            SELECT 1 FROM newcomer_activity activity
            WHERE activity.id=?5 AND activity.submission_id=submission.id
              AND activity.actor_person_id=?6 AND activity.kind='status_changed'
              AND activity.metadata_json='{"from_status_id":'
                || CAST(submission.status_id AS TEXT) || ',"to_status_id":'
                || CAST(CAST(?1 AS INTEGER) AS TEXT) || '}'
              AND activity.created_at=?7
              AND activity.operation_id=?8 AND activity.result_version=?9
          )
      `).bind(
        statusId, generated.now, captured.submissionId, mutationId,
        activityId, user.id, generated.now, captured.operationId, captured.expectedVersion + 1,
      ),
      finalizeClaim(db, captured, mutationId, true),
      mutationGuard(db, `
        NOT EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          JOIN newcomer_statuses status ON status.id=submission.status_id
          JOIN newcomer_activity activity ON activity.id=?5
            AND activity.submission_id=submission.id
          WHERE submission.id=?1 AND submission.version=?3
            AND submission.status_id=?4 AND status.active=1
            AND ((status.category='open' AND submission.closed_at IS NULL)
              OR (status.category='closed' AND submission.closed_at IS NOT NULL))
            AND activity.actor_person_id=?6 AND activity.kind='status_changed'
            AND activity.created_at=?7
            AND activity.metadata_json LIKE '{"from_status_id":%,"to_status_id":'
              || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}'
            AND EXISTS (
              SELECT 1 FROM newcomer_statuses old_status
              WHERE activity.metadata_json='{"from_status_id":'
                || CAST(old_status.id AS TEXT) || ',"to_status_id":'
                || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}'
                AND old_status.id<>?4
                AND ((status.category='open' AND submission.last_mutation_id=?2
                    AND submission.closed_at IS NULL)
                  OR (status.category='closed' AND old_status.category='open'
                    AND submission.last_mutation_id=?2 AND submission.closed_at=?7)
                  OR (status.category='closed' AND old_status.category='closed'
                    AND submission.last_mutation_id=?2 || '|' || submission.closed_at
                    AND length(submission.last_mutation_id)=56))
            )
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_activity
          WHERE id=?5 AND submission_id=?1 AND ${actorPredicate('?6')}
            AND kind='status_changed' AND created_at=?7
            AND operation_id=?8 AND result_version=?3
            AND metadata_json LIKE '{"from_status_id":%,"to_status_id":'
              || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}'
            AND metadata_json<>'{"from_status_id":'
              || CAST(CAST(?4 AS INTEGER) AS TEXT) || ',"to_status_id":'
              || CAST(CAST(?4 AS INTEGER) AS TEXT) || '}'
        ) OR
        (SELECT COUNT(*) FROM newcomer_activity WHERE id=?5)<>1
      `, [
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, statusId,
        activityId, user.id, generated.now, captured.operationId,
      ]),
    ];
    dispatched = true;
    await executeMutationBatch(db, statements);
    return { version: captured.expectedVersion + 1, operationId: captured.operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileStatus(db, user, captured, statusId);
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(captured.operationId);
    if (databaseConflict(error)) throw new NewcomerConflictError();
    throw new NewcomerPersistenceError();
  }
}

export interface ScheduleNewcomerFollowUpInput {
  submissionId: string;
  expectedVersion: number;
  followUpDate: string | null;
  operationId: string;
}

export async function scheduleNewcomerFollowUp(
  db: AppDb,
  user: SessionUser | null,
  input: ScheduleNewcomerFollowUpInput,
  runtime?: NewcomerMutationRuntime,
): Promise<NewcomerMutationResult> {
  assertPrivateAccess(user);
  const row = plainRow(input, ['submissionId', 'expectedVersion', 'followUpDate', 'operationId']);
  const captured = capturedCas(row);
  const followUpDate = row?.followUpDate === null
    ? null
    : typeof row?.followUpDate === 'string' && isValidDateStr(row.followUpDate)
      ? row.followUpDate : undefined;
  if (followUpDate === undefined) throw new NewcomerInvalidError();
  const metadata = followUpDate === null ? '{}' : JSON.stringify({ follow_up_date: followUpDate });
  const generated = mutationRuntime(runtime, 1, [captured.operationId]);
  const [activityId] = generated.ids;
  const mutationId = activityId;
  const changed = (parameter: string) => `(
    (CAST(${parameter} AS TEXT) IS NULL AND submission.next_follow_up_date IS NOT NULL) OR
    (CAST(${parameter} AS TEXT) IS NOT NULL AND (submission.next_follow_up_date IS NULL
      OR submission.next_follow_up_date<>CAST(${parameter} AS TEXT)))
  )`;
  let dispatched = false;
  try {
    const statements = [
      casClaim(db, captured, mutationId, generated.now),
      db.prepare(`
        INSERT INTO newcomer_activity
          (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
        SELECT ?1,submission.id,?2,'follow_up_scheduled',?3,?4,?5,?6
        FROM newcomer_submissions submission
        WHERE submission.id=?7 AND submission.last_mutation_id=?8 AND ${changed('?9')}
      `).bind(
        activityId, user.id, metadata, captured.operationId, captured.expectedVersion + 1,
        generated.now, captured.submissionId, mutationId, followUpDate,
      ),
      db.prepare(`
        UPDATE newcomer_submissions AS submission SET next_follow_up_date=CAST(?1 AS TEXT)
        WHERE submission.id=?2 AND submission.last_mutation_id=?3 AND ${changed('?1')}
      `).bind(followUpDate, captured.submissionId, mutationId),
      finalizeClaim(db, captured, mutationId),
      mutationGuard(db, `
        NOT EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          WHERE submission.id=?1 AND submission.last_mutation_id=?2 AND submission.version=?3
            AND ((CAST(?4 AS TEXT) IS NULL AND submission.next_follow_up_date IS NULL)
              OR (CAST(?4 AS TEXT) IS NOT NULL
                AND submission.next_follow_up_date=CAST(?4 AS TEXT)))
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_activity
          WHERE id=?5 AND submission_id=?1 AND ${actorPredicate('?6')}
            AND kind='follow_up_scheduled' AND metadata_json=?7 AND created_at=?8
            AND operation_id=?9 AND result_version=?3
        ) OR
        (SELECT COUNT(*) FROM newcomer_activity WHERE id=?5)<>1
      `, [
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, followUpDate,
        activityId, user.id, metadata, generated.now, captured.operationId,
      ]),
    ];
    dispatched = true;
    await executeMutationBatch(db, statements);
    return { version: captured.expectedVersion + 1, operationId: captured.operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileFollowUp(db, user, captured, followUpDate, metadata);
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(captured.operationId);
    if (databaseConflict(error)) throw new NewcomerConflictError();
    throw new NewcomerPersistenceError();
  }
}

export interface AddNewcomerNoteInput {
  submissionId: string;
  expectedVersion: number;
  body: string;
  operationId: string;
}

function safeNoteBody(value: unknown): string {
  if (typeof value !== 'string') throw new NewcomerInvalidError();
  let body: string;
  try { body = value.normalize('NFC').trim(); }
  catch { throw new NewcomerInvalidError(); }
  if (!body || UTF8.encode(body).byteLength > 10_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body)) {
    throw new NewcomerInvalidError();
  }
  return body;
}

export async function addNewcomerNote(
  db: AppDb,
  user: SessionUser | null,
  input: AddNewcomerNoteInput,
  runtime?: NewcomerMutationRuntime,
): Promise<AddNewcomerNoteResult> {
  assertPrivateAccess(user);
  const row = plainRow(input, ['submissionId', 'expectedVersion', 'body', 'operationId']);
  const captured = capturedCas(row);
  const body = safeNoteBody(row?.body);
  const generated = mutationRuntime(runtime, 1, [captured.operationId]);
  const [activityId] = generated.ids;
  const mutationId = activityId;
  const noteId = captured.operationId;
  const metadata = JSON.stringify({ note_id: noteId });
  let dispatched = false;
  try {
    const statements = [
      casClaim(db, captured, mutationId, generated.now),
      db.prepare(`
        INSERT INTO newcomer_notes (id,submission_id,author_person_id,body,created_at)
        SELECT ?1,submission.id,?2,?3,?4
        FROM newcomer_submissions submission
        WHERE submission.id=?5 AND submission.last_mutation_id=?6
      `).bind(noteId, user.id, body, generated.now, captured.submissionId, mutationId),
      db.prepare(`
        INSERT INTO newcomer_activity
          (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
        SELECT ?1,note.submission_id,?2,'note_added',?3,?4,?5,?6
        FROM newcomer_notes note
        JOIN newcomer_submissions submission ON submission.id=note.submission_id
          AND submission.last_mutation_id=?7
        WHERE note.id=?8 AND note.submission_id=?9
      `).bind(
        activityId, user.id, metadata, captured.operationId, captured.expectedVersion + 1,
        generated.now, mutationId, noteId, captured.submissionId,
      ),
      finalizeClaim(db, captured, mutationId),
      mutationGuard(db, `
        NOT EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          WHERE submission.id=?1 AND submission.last_mutation_id=?2 AND submission.version=?3
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_notes note
          WHERE note.id=?4 AND note.submission_id=?1 AND note.author_person_id=?5
            AND note.body=?6 AND note.created_at=?7
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_activity
          WHERE id=?8 AND submission_id=?1 AND ${actorPredicate('?5')}
            AND kind='note_added' AND metadata_json=?9 AND created_at=?7
            AND operation_id=?10 AND result_version=?3
        ) OR
        (SELECT COUNT(*) FROM newcomer_notes WHERE id=?4)<>1 OR
        (SELECT COUNT(*) FROM newcomer_activity WHERE id=?8)<>1
      `, [
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, noteId, user.id,
        body, generated.now, activityId, metadata, captured.operationId,
      ]),
    ];
    dispatched = true;
    await executeMutationBatch(db, statements);
    return { version: captured.expectedVersion + 1, noteId, operationId: captured.operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileNote(db, user, captured, body);
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(captured.operationId);
    if (databaseConflict(error)) throw new NewcomerConflictError();
    throw new NewcomerPersistenceError();
  }
}

export interface LinkNewcomerPersonInput {
  submissionId: string;
  expectedVersion: number;
  personId: number;
  operationId: string;
}

const NORMALIZED_PERSON_PHONE_SQL = `('+' || replace(replace(replace(replace(replace(
  substr(trim(person.phone),2),' ',''),'(',''),')',''),'-',''),'.',''))`;

const PERSON_CONTACT_MATCH_SQL = `(
  (submission.email IS NOT NULL AND person.email=submission.email) OR
  (submission.phone IS NOT NULL AND substr(trim(person.phone),1,1)='+'
    AND ${NORMALIZED_PERSON_PHONE_SQL}=submission.phone)
)`;

export async function linkNewcomerPerson(
  db: AppDb,
  user: SessionUser | null,
  input: LinkNewcomerPersonInput,
  runtime?: NewcomerMutationRuntime,
): Promise<NewcomerMutationResult> {
  assertPrivateAccess(user);
  const row = plainRow(input, ['submissionId', 'expectedVersion', 'personId', 'operationId']);
  const captured = capturedCas(row);
  const personId = positiveId(row?.personId);
  if (personId === null) throw new NewcomerInvalidError();
  const generated = mutationRuntime(runtime, 1, [captured.operationId]);
  const [activityId] = generated.ids;
  const mutationId = activityId;
  const metadata = JSON.stringify({ person_id: personId });
  let dispatched = false;
  try {
    const statements = [
      casClaim(db, captured, mutationId, generated.now),
      db.prepare(`
        UPDATE people AS person SET updated_at=person.updated_at
        WHERE person.id=?1 AND person.active=1 AND person.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM newcomer_submissions submission
            WHERE submission.id=?2 AND submission.last_mutation_id=?3
              AND (submission.linked_person_id IS NULL OR submission.linked_person_id<>?1)
              AND ${PERSON_CONTACT_MATCH_SQL}
          )
        RETURNING id
      `).bind(personId, captured.submissionId, mutationId),
      db.prepare(`
        INSERT INTO newcomer_activity
          (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
        SELECT ?1,submission.id,?2,'person_linked',?3,?4,?5,?6
        FROM newcomer_submissions submission
        WHERE submission.id=?7 AND submission.last_mutation_id=?8
          AND (submission.linked_person_id IS NULL OR submission.linked_person_id<>?9)
          AND EXISTS (
            SELECT 1 FROM people person
            WHERE person.id=?9 AND person.active=1 AND person.deleted_at IS NULL
              AND ${PERSON_CONTACT_MATCH_SQL}
          )
      `).bind(
        activityId, user.id, metadata, captured.operationId, captured.expectedVersion + 1,
        generated.now, captured.submissionId, mutationId, personId,
      ),
      db.prepare(`
        UPDATE newcomer_submissions AS submission SET linked_person_id=?1
        WHERE submission.id=?2 AND submission.last_mutation_id=?3
          AND (submission.linked_person_id IS NULL OR submission.linked_person_id<>?1)
          AND EXISTS (
            SELECT 1 FROM people person
            WHERE person.id=?1 AND person.active=1 AND person.deleted_at IS NULL
              AND ${PERSON_CONTACT_MATCH_SQL}
          )
          AND EXISTS (
            SELECT 1 FROM newcomer_activity activity
            WHERE activity.id=?4 AND activity.submission_id=submission.id
              AND activity.actor_person_id=?5 AND activity.kind='person_linked'
              AND activity.metadata_json=?6 AND activity.created_at=?7
              AND activity.operation_id=?8 AND activity.result_version=?9
          )
      `).bind(
        personId, captured.submissionId, mutationId,
        activityId, user.id, metadata, generated.now,
        captured.operationId, captured.expectedVersion + 1,
      ),
      finalizeClaim(db, captured, mutationId),
      mutationGuard(db, `
        NOT EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          JOIN people person ON person.id=submission.linked_person_id
          WHERE submission.id=?1 AND submission.last_mutation_id=?2 AND submission.version=?3
            AND submission.linked_person_id=?4 AND person.active=1 AND person.deleted_at IS NULL
            AND ${PERSON_CONTACT_MATCH_SQL}
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_activity
          WHERE id=?5 AND submission_id=?1 AND ${actorPredicate('?6')}
            AND kind='person_linked' AND metadata_json=?7 AND created_at=?8
            AND operation_id=?9 AND result_version=?3
        ) OR
        (SELECT COUNT(*) FROM newcomer_activity WHERE id=?5)<>1
      `, [
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, personId,
        activityId, user.id, metadata, generated.now, captured.operationId,
      ]),
    ];
    dispatched = true;
    await executeMutationBatch(db, statements);
    return { version: captured.expectedVersion + 1, operationId: captured.operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileLink(db, user, captured, personId, metadata);
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(captured.operationId);
    if (databaseConflict(error)) throw new NewcomerConflictError();
    throw new NewcomerPersistenceError();
  }
}

export interface CreateNewcomerVisitorInput {
  submissionId: string;
  expectedVersion: number;
  operationId: string;
}

async function visitorEmailMissingAfterRollback(db: AppDb, captured: CapturedCas): Promise<boolean> {
  try {
    const result = await db.prepare(`
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM newcomer_submissions
        WHERE id=?1 AND version=?2 AND deleted_at IS NULL
          AND email IS NULL AND linked_person_id IS NULL
      ) THEN 1 ELSE 0 END AS email_missing
    `).bind(captured.submissionId, captured.expectedVersion).first<unknown>();
    const row = plainRow(result, ['email_missing']);
    const missing = row ? bool(row.email_missing) : null;
    if (missing === null) throw new NewcomerPersistenceError();
    return missing;
  } catch (error) {
    if (error instanceof NewcomerPersistenceError) throw error;
    throw new NewcomerPersistenceError();
  }
}

export async function createNewcomerVisitor(
  db: AppDb,
  user: SessionUser | null,
  input: CreateNewcomerVisitorInput,
  runtime?: NewcomerMutationRuntime,
): Promise<CreateNewcomerVisitorResult> {
  assertPrivateAccess(user);
  if (!hasAreaAccess(user, 'people')) throw new NewcomerForbiddenError();
  const row = plainRow(input, ['submissionId', 'expectedVersion', 'operationId']);
  const captured = capturedCas(row);
  const generated = mutationRuntime(runtime, 1, [captured.operationId]);
  const [activityId] = generated.ids;
  const mutationId = activityId;
  let dispatched = false;
  try {
    const statements = [
      casClaim(db, captured, mutationId, generated.now),
      db.prepare(`
        INSERT INTO people (
          first_name,last_name,display_name,email,phone,avatar_url,role,active,session_epoch,
          calendar_token,lang,created_at,updated_at,deleted_at,birthday,address,membership_status,
          joined_on,finance,stripe_customer_id,super_admin,admin_areas,pending_email
        )
        SELECT '','',submission.name,submission.email,submission.phone,NULL,'member',1,0,
          ?3,submission.locale,?1,?1,NULL,NULL,NULL,'visitor',NULL,0,NULL,0,'',NULL
        FROM newcomer_submissions submission
        WHERE submission.id=?2 AND submission.last_mutation_id=?3
          AND submission.email IS NOT NULL AND submission.linked_person_id IS NULL
        RETURNING id
      `).bind(generated.now, captured.submissionId, mutationId),
      db.prepare(`
        UPDATE newcomer_submissions AS submission SET linked_person_id=(
          SELECT person.id FROM newcomer_submissions card
          JOIN people person ON person.calendar_token=?3 AND person.email=card.email
            AND person.deleted_at IS NULL AND card.id=submission.id
        )
        WHERE submission.id=?1 AND submission.last_mutation_id=?2
          AND submission.email IS NOT NULL AND submission.linked_person_id IS NULL
          AND EXISTS (
            SELECT 1 FROM people person
            WHERE person.calendar_token=?3 AND person.email=submission.email
              AND person.deleted_at IS NULL
          )
      `).bind(captured.submissionId, mutationId, mutationId),
      db.prepare(`
        INSERT INTO newcomer_activity
          (id,submission_id,actor_person_id,kind,metadata_json,operation_id,result_version,created_at)
        SELECT ?1,submission.id,?2,'visitor_created',
          '{"person_id":' || CAST(submission.linked_person_id AS TEXT) || '}',?3,?4,?5
        FROM newcomer_submissions submission
        JOIN people person ON person.id=submission.linked_person_id AND person.calendar_token=?8
        WHERE submission.id=?6 AND submission.last_mutation_id=?7
          AND submission.linked_person_id IS NOT NULL
      `).bind(
        activityId, user.id, captured.operationId, captured.expectedVersion + 1,
        generated.now, captured.submissionId, mutationId, mutationId,
      ),
      db.prepare(`
        UPDATE people AS person SET calendar_token=NULL
        WHERE person.calendar_token=?1 AND EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          JOIN newcomer_activity activity ON activity.submission_id=submission.id
          WHERE submission.id=?2 AND submission.last_mutation_id=?1
            AND submission.linked_person_id=person.id
            AND activity.id=?3 AND activity.actor_person_id=?4
            AND activity.kind='visitor_created'
            AND activity.metadata_json='{"person_id":' || CAST(person.id AS TEXT) || '}'
            AND activity.created_at=?5
            AND activity.operation_id=?6 AND activity.result_version=?7
        )
        RETURNING id
      `).bind(
        mutationId, captured.submissionId, activityId, user.id, generated.now,
        captured.operationId, captured.expectedVersion + 1,
      ),
      finalizeClaim(db, captured, mutationId),
      mutationGuard(db, `
        NOT EXISTS (
          SELECT 1 FROM newcomer_submissions submission
          JOIN people person ON person.id=submission.linked_person_id
          WHERE submission.id=?1 AND submission.last_mutation_id=?2 AND submission.version=?3
            AND submission.email IS NOT NULL AND person.email=submission.email
            AND person.first_name='' AND person.last_name='' AND person.display_name=submission.name
            AND ((submission.phone IS NULL AND person.phone IS NULL) OR person.phone=submission.phone)
            AND person.avatar_url IS NULL AND person.role='member' AND person.active=1
            AND person.session_epoch=0 AND person.calendar_token IS NULL AND person.lang=submission.locale
            AND person.deleted_at IS NULL AND person.birthday IS NULL AND person.address IS NULL
            AND person.membership_status='visitor' AND person.joined_on IS NULL AND person.finance=0
            AND person.stripe_customer_id IS NULL AND person.super_admin=0 AND person.admin_areas=''
            AND person.pending_email IS NULL AND person.created_at=?4 AND person.updated_at=?4
        ) OR
        NOT EXISTS (
          SELECT 1 FROM newcomer_activity activity
          JOIN newcomer_submissions submission ON submission.id=activity.submission_id
          WHERE activity.id=?5 AND activity.submission_id=?1 AND ${actorPredicate('?6')}
            AND activity.kind='visitor_created' AND activity.created_at=?4
            AND activity.metadata_json='{"person_id":'
              || CAST(submission.linked_person_id AS TEXT) || '}'
            AND activity.operation_id=?8 AND activity.result_version=?3
            AND submission.last_mutation_id=?2
        ) OR
        (SELECT COUNT(*) FROM newcomer_activity WHERE id=?5)<>1 OR
        EXISTS (SELECT 1 FROM people WHERE calendar_token=?7)
      `, [
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, generated.now,
        activityId, user.id, mutationId, captured.operationId,
      ]),
      db.prepare(`
        SELECT submission.linked_person_id AS id
        FROM newcomer_submissions submission
        JOIN people person ON person.id=submission.linked_person_id
        JOIN newcomer_activity activity ON activity.id=?5
          AND activity.submission_id=submission.id
        WHERE submission.id=?1 AND submission.last_mutation_id=?2 AND submission.version=?3
          AND submission.email IS NOT NULL AND person.email=submission.email
          AND person.calendar_token IS NULL AND person.active=1 AND person.deleted_at IS NULL
          AND person.role='member' AND person.session_epoch=0 AND person.finance=0
          AND person.super_admin=0 AND person.admin_areas='' AND person.membership_status='visitor'
          AND activity.actor_person_id=?6 AND activity.kind='visitor_created'
          AND activity.metadata_json='{"person_id":'
            || CAST(submission.linked_person_id AS TEXT) || '}'
          AND activity.created_at=?4
          AND activity.operation_id=?7 AND activity.result_version=?3
      `).bind(
        captured.submissionId, captured.operationId, captured.expectedVersion + 1, generated.now,
        activityId, user.id, captured.operationId,
      ),
    ];
    dispatched = true;
    const results = batchResults(await db.batch(statements), statements.length);
    for (const result of results) resultRows(result, 101);
    const proofRows = resultRows(results[results.length - 1], 1);
    if (proofRows.length !== 1) throw new NewcomerPersistenceError();
    const proof = plainRow(proofRows[0], ['id']);
    const personId = proof ? positiveId(proof.id) : null;
    if (personId === null) throw new NewcomerPersistenceError();
    return { version: captured.expectedVersion + 1, personId, operationId: captured.operationId };
  } catch (error) {
    if (!dispatched) rethrowMutation(error);
    const reconciled = await reconcileVisitor(db, user, captured);
    if (reconciled.status === 'applied') return reconciled.value;
    if (reconciled.status === 'mismatch') throw new NewcomerConflictError();
    if (reconciled.status === 'unknown') throw new NewcomerOutcomeUnknownError(captured.operationId);
    if (databaseConflict(error)) {
      if (await visitorEmailMissingAfterRollback(db, captured)) throw new NewcomerEmailRequiredError();
      throw new NewcomerConflictError();
    }
    throw new NewcomerPersistenceError();
  }
}

export interface CreateNewcomerStatusInput {
  key: string;
  category: 'open' | 'closed';
  sort: number;
  active: boolean;
  labelEn: string;
  labelZh: string;
}

export async function createNewcomerStatus(
  db: AppDb,
  user: SessionUser | null,
  input: CreateNewcomerStatusInput,
): Promise<number> {
  assertSuperAdmin(user);
  const row = plainRow(input, ['key', 'category', 'sort', 'active', 'labelEn', 'labelZh']);
  const key = row && typeof row.key === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(row.key) ? row.key : null;
  const category = row?.category === 'open' || row?.category === 'closed' ? row.category : null;
  const active = row ? row.active : null;
  if (!key || !category || !validSort(row?.sort) || typeof active !== 'boolean') throw new NewcomerInvalidError();
  const labelEn = boundedSettingText(row.labelEn, 100);
  const labelZh = boundedSettingText(row.labelZh, 100);
  try {
    const statements = [
      db.prepare(`
        INSERT INTO newcomer_statuses (id,key,category,sort,active,is_initial)
        SELECT CASE WHEN COUNT(*)<100 THEN COALESCE(MAX(id),5)+1 ELSE 0 END,
          ?1,?2,?3,?4,0 FROM newcomer_statuses
        RETURNING id
      `).bind(key, category, row.sort, active ? 1 : 0),
      db.prepare(`INSERT INTO newcomer_status_i18n (status_id,locale,label)
        SELECT id,'en',?1 FROM newcomer_statuses WHERE key=?2 RETURNING status_id`).bind(labelEn, key),
      db.prepare(`INSERT INTO newcomer_status_i18n (status_id,locale,label)
        SELECT id,'zh',?1 FROM newcomer_statuses WHERE key=?2 RETURNING status_id`).bind(labelZh, key),
    ];
    const results = batchResults(await db.batch(statements), statements.length);
    const created = resultRows(results[0], 1);
    if (created.length === 0) throw new NewcomerLimitError();
    const createdRow = plainRow(created[0], ['id']);
    const id = createdRow ? positiveId(createdRow.id) : null;
    if (id === null || id <= 5) throw new NewcomerPersistenceError();
    for (let index = 1; index < results.length; index += 1) mutationRows(results[index], 1);
    return id;
  } catch (error) {
    rethrowMutation(error);
  }
}

export interface UpdateNewcomerStatusInput {
  id: number;
  sort: number;
  active: boolean;
  initialStatusId: number;
  labelEn: string;
  labelZh: string;
}

export async function updateNewcomerStatus(
  db: AppDb,
  user: SessionUser | null,
  input: UpdateNewcomerStatusInput,
): Promise<void> {
  assertSuperAdmin(user);
  const row = plainRow(input, ['id', 'sort', 'active', 'initialStatusId', 'labelEn', 'labelZh']);
  const id = row ? positiveId(row.id) : null;
  const initialStatusId = row ? positiveId(row.initialStatusId) : null;
  if (id === null || initialStatusId === null || !validSort(row?.sort) || typeof row?.active !== 'boolean') {
    throw new NewcomerInvalidError();
  }
  const labelEn = boundedSettingText(row.labelEn, 100);
  const labelZh = boundedSettingText(row.labelZh, 100);
  const active = row.active ? 1 : 0;
  try {
    const statements = [
      db.prepare(`
        UPDATE newcomer_statuses SET is_initial=0
        WHERE is_initial=1 AND id<>?1 AND EXISTS (
          SELECT 1 FROM newcomer_statuses target
          WHERE target.id=?1 AND target.category='open'
            AND ((target.id<>?2 AND target.active=1) OR (target.id=?2 AND ?3=1))
        )
      `).bind(initialStatusId, id, active),
      db.prepare(`UPDATE newcomer_statuses SET sort=?1,active=?2 WHERE id=?3 RETURNING id`)
        .bind(row.sort, active, id),
      db.prepare(`UPDATE newcomer_statuses SET is_initial=1
        WHERE id=? AND category='open' AND active=1 RETURNING id`).bind(initialStatusId),
      db.prepare(`INSERT INTO newcomer_status_i18n (status_id,locale,label) VALUES (?1,'en',?2)
        ON CONFLICT(status_id,locale) DO UPDATE SET label=excluded.label RETURNING status_id`).bind(id, labelEn),
      db.prepare(`INSERT INTO newcomer_status_i18n (status_id,locale,label) VALUES (?1,'zh',?2)
        ON CONFLICT(status_id,locale) DO UPDATE SET label=excluded.label RETURNING status_id`).bind(id, labelZh),
      db.prepare(`
        INSERT INTO newcomer_status_i18n (status_id,locale,label)
        SELECT 0,'en','guard' WHERE
          NOT EXISTS (SELECT 1 FROM newcomer_statuses WHERE id=?1 AND sort=?2 AND active=?3) OR
          NOT EXISTS (SELECT 1 FROM newcomer_statuses
            WHERE id=?4 AND active=1 AND category='open' AND is_initial=1) OR
          (SELECT COUNT(*) FROM newcomer_statuses
            WHERE active=1 AND category='open' AND is_initial=1)<>1
      `).bind(id, row.sort, active, initialStatusId),
    ];
    const results = batchResults(await db.batch(statements), statements.length);
    mutationRows(results[1], 1);
    mutationRows(results[2], 1);
    mutationRows(results[3], 1);
    mutationRows(results[4], 1);
    if (resultRows(results[5], 1).length !== 0) throw new NewcomerPersistenceError();
  } catch (error) {
    rethrowMutation(error);
  }
}

export interface NewcomerFieldOptionInput {
  value: string;
  sort: number;
  active: boolean;
  labelEn: string;
  labelZh: string;
}

interface SafeOption extends NewcomerFieldOptionInput {}

function safeOptions(value: unknown): SafeOption[] {
  const candidates = capturedArray(value, NEWCOMER_DB_LIMITS.optionsPerField);
  if (!candidates) throw new NewcomerInvalidError();
  const options: SafeOption[] = [];
  const values = new Set<string>();
  for (const candidate of candidates) {
    const row = plainRow(candidate, ['value', 'sort', 'active', 'labelEn', 'labelZh']);
    const optionValue = row && typeof row.value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(row.value)
      ? row.value : null;
    if (!optionValue || values.has(optionValue) || !validSort(row?.sort) || typeof row?.active !== 'boolean') {
      throw new NewcomerInvalidError();
    }
    values.add(optionValue);
    options.push({
      value: optionValue,
      sort: row.sort,
      active: row.active,
      labelEn: boundedSettingText(row.labelEn, 100) as string,
      labelZh: boundedSettingText(row.labelZh, 100) as string,
    });
  }
  return options;
}

interface CommonFieldInput {
  required: boolean;
  active: boolean;
  sort: number;
  labelEn: string;
  labelZh: string;
  helpEn: string | null;
  helpZh: string | null;
  options: NewcomerFieldOptionInput[];
}

function safeFieldCommon(row: DataRow): CommonFieldInput {
  if (typeof row.required !== 'boolean' || typeof row.active !== 'boolean' || !validSort(row.sort)) {
    throw new NewcomerInvalidError();
  }
  return {
    required: row.required,
    active: row.active,
    sort: row.sort,
    labelEn: boundedSettingText(row.labelEn, 100) as string,
    labelZh: boundedSettingText(row.labelZh, 100) as string,
    helpEn: boundedSettingText(row.helpEn, 500, true),
    helpZh: boundedSettingText(row.helpZh, 500, true),
    options: safeOptions(row.options),
  };
}

function optionStatements(
  db: AppDb,
  fieldLookup: { column: 'key' | 'id'; value: string | number },
  options: SafeOption[],
) {
  const updateExisting = fieldLookup.column === 'id';
  const suffix = fieldLookup.column === 'key'
    ? { insert: 'key=?4', label: 'key=?3' }
    : { insert: "id=?4 AND fixed=0 AND type='select'", label: "id=?3 AND fixed=0 AND type='select'" };
  return options.flatMap((option) => [
    db.prepare(`INSERT INTO newcomer_field_options (field_id,value,sort,active)
      SELECT id,?1,?2,?3 FROM newcomer_fields WHERE ${suffix.insert}
      ${updateExisting ? 'ON CONFLICT(field_id,value) DO UPDATE SET sort=excluded.sort,active=excluded.active' : ''}
      RETURNING field_id,value`).bind(option.value, option.sort, option.active ? 1 : 0, fieldLookup.value),
    db.prepare(`INSERT INTO newcomer_field_option_i18n (field_id,value,locale,label)
      SELECT id,?1,'en',?2 FROM newcomer_fields WHERE ${suffix.label}
      ${updateExisting ? 'ON CONFLICT(field_id,value,locale) DO UPDATE SET label=excluded.label' : ''}
      RETURNING field_id,value`).bind(option.value, option.labelEn, fieldLookup.value),
    db.prepare(`INSERT INTO newcomer_field_option_i18n (field_id,value,locale,label)
      SELECT id,?1,'zh',?2 FROM newcomer_fields WHERE ${suffix.label}
      ${updateExisting ? 'ON CONFLICT(field_id,value,locale) DO UPDATE SET label=excluded.label' : ''}
      RETURNING field_id,value`).bind(option.value, option.labelZh, fieldLookup.value),
  ]);
}

export interface CreateNewcomerFieldInput extends CommonFieldInput {
  key: string;
  type: NewcomerFieldType;
}

export async function createNewcomerField(
  db: AppDb,
  user: SessionUser | null,
  input: CreateNewcomerFieldInput,
): Promise<number> {
  assertSuperAdmin(user);
  const row = plainRow(input, [
    'key', 'type', 'required', 'active', 'sort', 'labelEn', 'labelZh', 'helpEn', 'helpZh', 'options',
  ]);
  const key = row && typeof row.key === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(row.key) ? row.key : null;
  const type = row && isNewcomerFieldType(row.type) ? row.type : null;
  if (!row || !key || !type) throw new NewcomerInvalidError();
  const common = safeFieldCommon(row);
  if ((type === 'select') !== (common.options.length > 0) || (type === 'select' && !common.options.some((option) => option.active))) {
    throw new NewcomerInvalidError();
  }
  const newActiveOptions = common.options.filter((option) => option.active).length;
  try {
    const statements = [
      // A no-op write on one protected core row is the cross-backend mutex for
      // the global active-option cap. D1 serializes the batch; PostgreSQL waits
      // on this row so the following COUNT observes the preceding commit.
      db.prepare('UPDATE newcomer_fields SET sort=sort WHERE id=1 RETURNING id'),
      db.prepare(`
        INSERT INTO newcomer_fields (id,key,type,required,active,sort,fixed)
        SELECT CASE WHEN SUM(CASE WHEN id>7 THEN 1 ELSE 0 END)<100
          AND (SELECT COUNT(*) FROM newcomer_field_options WHERE active=1)+?6<=1000
          THEN COALESCE(MAX(id),7)+1 ELSE 0 END,?1,?2,?3,?4,?5,0 FROM newcomer_fields
        RETURNING id
      `).bind(key, type, common.required ? 1 : 0, common.active ? 1 : 0, common.sort, newActiveOptions),
      db.prepare(`INSERT INTO newcomer_field_i18n (field_id,locale,label,help)
        SELECT id,'en',?1,?2 FROM newcomer_fields WHERE key=?3 RETURNING field_id`)
        .bind(common.labelEn, common.helpEn, key),
      db.prepare(`INSERT INTO newcomer_field_i18n (field_id,locale,label,help)
        SELECT id,'zh',?1,?2 FROM newcomer_fields WHERE key=?3 RETURNING field_id`)
        .bind(common.labelZh, common.helpZh, key),
      ...optionStatements(db, { column: 'key', value: key }, common.options),
    ];
    const results = batchResults(await db.batch(statements), statements.length);
    mutationRows(results[0], 1);
    const created = resultRows(results[1], 1);
    if (created.length === 0) throw new NewcomerLimitError();
    const createdRow = plainRow(created[0], ['id']);
    const id = createdRow ? positiveId(createdRow.id) : null;
    if (id === null || id <= 7) throw new NewcomerPersistenceError();
    for (let index = 2; index < results.length; index += 1) mutationRows(results[index], 1);
    return id;
  } catch (error) {
    rethrowMutation(error);
  }
}

export interface UpdateNewcomerFieldInput extends CommonFieldInput {
  id: number;
}

export async function updateNewcomerField(
  db: AppDb,
  user: SessionUser | null,
  input: UpdateNewcomerFieldInput,
): Promise<void> {
  assertSuperAdmin(user);
  const row = plainRow(input, [
    'id', 'required', 'active', 'sort', 'labelEn', 'labelZh', 'helpEn', 'helpZh', 'options',
  ]);
  if (!row) throw new NewcomerInvalidError();
  const id = positiveId(row.id);
  if (id === null) throw new NewcomerInvalidError();
  const common = safeFieldCommon(row);
  if (id <= 7 && (common.required || !common.active || common.options.length !== 0)) throw new NewcomerInvalidError();
  const optionCount = common.options.length;
  try {
    const optionWrites = optionStatements(db, { column: 'id', value: id }, common.options);
    const statements = [
      db.prepare('UPDATE newcomer_fields SET sort=sort WHERE id=1 RETURNING id'),
      db.prepare(`
        UPDATE newcomer_fields SET
          required=CASE WHEN fixed=1 THEN required ELSE ?1 END,
          active=CASE WHEN fixed=1 THEN active ELSE ?2 END,
          sort=?3
        WHERE id=?4 AND (
          (fixed=1 AND ?1=0 AND ?2=1 AND ?5=0) OR
          (fixed=0 AND (type='select' OR (type<>'select' AND ?5=0)))
        )
        RETURNING id,type,fixed
      `).bind(common.required ? 1 : 0, common.active ? 1 : 0, common.sort, id, optionCount),
      db.prepare(`INSERT INTO newcomer_field_i18n (field_id,locale,label,help) VALUES (?1,'en',?2,?3)
        ON CONFLICT(field_id,locale) DO UPDATE SET label=excluded.label,help=excluded.help RETURNING field_id`)
        .bind(id, common.labelEn, common.helpEn),
      db.prepare(`INSERT INTO newcomer_field_i18n (field_id,locale,label,help) VALUES (?1,'zh',?2,?3)
        ON CONFLICT(field_id,locale) DO UPDATE SET label=excluded.label,help=excluded.help RETURNING field_id`)
        .bind(id, common.labelZh, common.helpZh),
      ...optionWrites,
      db.prepare(`
        INSERT INTO newcomer_field_i18n (field_id,locale,label)
        SELECT 0,'en','guard' WHERE
          NOT EXISTS (SELECT 1 FROM newcomer_fields field
            WHERE field.id=?1 AND field.required=?2 AND field.active=?3 AND field.sort=?4 AND (
              (field.fixed=1 AND ?2=0 AND ?3=1 AND ?5=0) OR
              (field.fixed=0 AND (field.type='select' OR (field.type<>'select' AND ?5=0)))
            )) OR
          (SELECT COUNT(*) FROM newcomer_field_options WHERE field_id=?1)>100 OR
          EXISTS (SELECT 1 FROM newcomer_fields field WHERE field.id=?1 AND (
            (field.fixed=1 AND EXISTS (SELECT 1 FROM newcomer_field_options option WHERE option.field_id=field.id)) OR
            (field.type<>'select' AND EXISTS (SELECT 1 FROM newcomer_field_options option WHERE option.field_id=field.id)) OR
            (field.fixed=0 AND field.type='select' AND NOT EXISTS (
              SELECT 1 FROM newcomer_field_options option WHERE option.field_id=field.id AND option.active=1
            ))
          )) OR
          (SELECT COUNT(*) FROM newcomer_field_options WHERE active=1)>1000
      `).bind(id, common.required ? 1 : 0, common.active ? 1 : 0, common.sort, optionCount),
    ];
    const results = batchResults(await db.batch(statements), statements.length);
    mutationRows(results[0], 1);
    mutationRows(results[1], 1);
    mutationRows(results[2], 1);
    mutationRows(results[3], 1);
    for (let index = 4; index < 4 + optionWrites.length; index += 1) mutationRows(results[index], 1);
    if (resultRows(results[results.length - 1], 1).length !== 0) throw new NewcomerPersistenceError();
  } catch (error) {
    rethrowMutation(error);
  }
}
