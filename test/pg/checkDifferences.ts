// Where the CHECKs of a shared table differ between D1 and Postgres, in the rule text of checkConstraints.ts.
// Both sides are written out, so a change on either side fails the parity test, and so does an entry that no
// longer describes a difference. Merged migrations are frozen: closing a "different" entry takes a new forward
// migration, and then the entry goes.
import { createHash } from 'node:crypto';

interface CheckSides {
  /** The rules only D1 has, or a fingerprint of those that mention a column when they are too long to read. */
  d1: string[] | { mentioning: string; fingerprint: string };
  /** The rules only Postgres has. */
  postgres: string[];
}

/** One rule in two spellings that checkConstraints.ts does not reduce. The test runs the samples on both engines. */
export interface SameCheckSpelledDifferently extends CheckSides {
  table: string;
  reason: string;
  /** The columns of one sample, in order. */
  columns: string[];
  accepts: string[][];
  rejects: string[][];
}

/** One backend accepts a value that the other refuses. */
export interface DifferentCheck extends CheckSides {
  table: string;
  reason: string;
}

export const fingerprintOfRules = (rules: string[]) =>
  createHash('sha256').update([...rules].sort().join('\n')).digest('hex').slice(0, 16);

/**
 * The Postgres functions that CHECKs call, with a fingerprint of the body. After a change, compare the function
 * with the D1 spelling again and extend its samples, here or in checkConstraints.ts.
 */
export const POSTGRES_CHECK_FUNCTIONS: Record<string, string> = {
  // The stand-in for SQLite's date(). It calls the sqlite_compat_* functions, which only the samples cover.
  date: 'c358d87f794e3774',
  newcomer_valid_activity_metadata: '97c68eb6222aeb2b',
  newcomer_valid_date: '574c57ddd9e4553e',
  newcomer_valid_email: '808248e42631e2b7',
  newcomer_valid_timestamp: 'e4d3aa47777f849d',
  newcomer_valid_uuid: 'aec9aad889bac6a2',
};

const each = (values: string[]) => values.map((value) => [value]);
const UUID = '11111111-1111-4111-8111-11111111111a';

export const SAME_CHECKS_SPELLED_DIFFERENTLY: SameCheckSpelledDifferently[] = [
  {
    table: 'audit_events',
    reason: 'exactly {"people":n,"notes":n} with n from 0 to 5000, read with json_extract or with jsonb operators',
    d1: [
      `json_extract(structural_counts_json, '$.notes') <= 5000`,
      `json_extract(structural_counts_json, '$.notes') >= 0`,
      `json_extract(structural_counts_json, '$.people') <= 5000`,
      `json_extract(structural_counts_json, '$.people') >= 0`,
      `json_object('people', json_extract(structural_counts_json, '$.people'), 'notes', json_extract(structural_counts_json, '$.notes')) = structural_counts_json`,
      `json_type(structural_counts_json, '$.notes') = 'integer'`,
      `json_type(structural_counts_json, '$.people') = 'integer'`,
    ],
    postgres: [
      `cast(->>(cast(structural_counts_json as jsonb), 'notes') as integer) <= 5000`,
      `cast(->>(cast(structural_counts_json as jsonb), 'notes') as integer) >= 0`,
      `cast(->>(cast(structural_counts_json as jsonb), 'people') as integer) <= 5000`,
      `cast(->>(cast(structural_counts_json as jsonb), 'people') as integer) >= 0`,
      `jsonb_build_object('people', cast(->>(cast(structural_counts_json as jsonb), 'people') as integer), 'notes', cast(->>(cast(structural_counts_json as jsonb), 'notes') as integer)) = cast(structural_counts_json as jsonb)`,
      `jsonb_typeof(->(cast(structural_counts_json as jsonb), 'notes')) = 'number'`,
      `jsonb_typeof(->(cast(structural_counts_json as jsonb), 'people')) = 'number'`,
      `regex(->>(cast(structural_counts_json as jsonb), 'notes'), '^(0|[1-9][0-9]{0,3})$')`,
      `regex(->>(cast(structural_counts_json as jsonb), 'people'), '^(0|[1-9][0-9]{0,3})$')`,
      `||(||(||(||('{"people":', ->>(cast(structural_counts_json as jsonb), 'people')), ',"notes":'), ->>(cast(structural_counts_json as jsonb), 'notes')), '}') = structural_counts_json`,
    ],
    columns: ['structural_counts_json'],
    accepts: each(['{"people":1,"notes":0}', '{"people":0,"notes":5000}', '{"people":5000,"notes":5000}']),
    rejects: each([
      '{"people":5001,"notes":0}', '{"people":0,"notes":5001}', '{"people":-1,"notes":0}', '{"people": 1,"notes":0}',
      '{"notes":0,"people":1}', '{"people":1}', '{"people":1,"notes":0,"x":1}', '{"people":1.0,"notes":0}',
      '{"people":"1","notes":0}', '{"people":null,"notes":0}', '{"people":01,"notes":0}', '{"people":1e2,"notes":0}',
      '{"people":1,"notes":0} ', '[]', 'x',
    ]),
  },
  {
    table: 'newcomer_activity',
    reason: 'the same list of metadata keys, types and key order, written out on D1 and in a function on Postgres',
    d1: { mentioning: 'metadata_json', fingerprint: 'b9517c55b5b7c135' },
    postgres: ['newcomer_valid_activity_metadata(metadata_json)'],
    columns: ['metadata_json'],
    accepts: each([
      '{}', '{"assignee_person_id":1}', '{"assignee_person_id":2147483647}', '{"assignee_person_id":1,"status_id":2}',
      '{"from_status_id":1,"to_status_id":4,"person_id":3}', '{"from_assignee_person_id":1,"to_assignee_person_id":2}',
      `{"note_id":"${UUID}"}`, '{"follow_up_date":"2026-02-28"}', `{"note_id":"${UUID}","follow_up_date":"2026-01-01"}`,
    ]),
    rejects: each([
      '', 'x', '[]', '{ }', '{"other":1}', '{"assignee_person_id":0}', '{"assignee_person_id":2147483648}',
      '{"assignee_person_id":null}', '{"assignee_person_id":"1"}', '{"assignee_person_id":1.0}', '{"status_id":true}',
      '{"status_id":2,"assignee_person_id":1}', '{"assignee_person_id":1, "status_id":2}', '{"status_id":1,"status_id":1}',
      '{"note_id":"x"}', `{"note_id":"${UUID.toUpperCase()}"}`, '{"follow_up_date":"2026-02-30"}',
      '{"follow_up_date":"0000-01-01"}', '{"follow_up_date":"10000-1-1"}',
    ]),
  },
  {
    table: 'newcomer_rate_limits',
    reason: 'expires_at is window_start plus 48 hours, computed with datetime() or with an interval',
    d1: [
      `(date(substr(expires_at, 1, 10), '+0 days') = substr(expires_at, 1, 10)) is true`,
      `(datetime(expires_at, '+0 seconds') = expires_at) is true`,
      `(datetime(window_start, '+48 hours') = expires_at) is true`,
      'octet_length(expires_at) <= 19',
      'octet_length(expires_at) >= 19',
    ],
    postgres: [
      'calendar timestamp(expires_at)',
      `to_char(+(cast(window_start as timestamp without time zone), cast('48:00:00' as interval)), 'YYYY-MM-DD HH24:MI:SS') = expires_at`,
    ],
    columns: ['window_start', 'expires_at'],
    accepts: [
      ['2026-01-01 00:00:00', '2026-01-03 00:00:00'], ['2026-02-27 10:20:00', '2026-03-01 10:20:00'],
      // A change to summer time in between does not move it.
      ['2026-03-07 00:00:00', '2026-03-09 00:00:00'],
    ],
    rejects: [
      ['2026-01-01 00:00:00', '2026-01-02 00:00:00'], ['2026-01-01 00:00:00', '2026-01-03 00:00:01'],
      ['2026-01-01 00:00:00', 'x'], ['x', 'y'], ['9999-12-31 00:00:00', '10000-01-02 00:00:00'],
    ],
  },
  {
    table: 'service_attendance',
    // service_type_checkin_events has the same rule for starts_on and ends_on.
    reason: 'the same text on both sides, but date() is built into SQLite and a function of this project on Postgres',
    d1: [],
    postgres: [],
    columns: ['attendance_date'],
    accepts: each(['2026-01-01', '2024-02-29', '0001-01-01', '9999-12-31']),
    rejects: each([
      '', 'x', '2026-1-01', '2026-13-01', '2026-00-10', '2026-02-29', '2026-04-31', '0000-01-01', '2026/01/01',
      '2026-01-0a', '2026-01-01 ',
    ]),
  },
];

const lengths =(column: string, min: number, max: number): CheckSides => ({
  d1: [`length(${column}) >= ${min}`, `length(${column}) <= ${max}`],
  postgres: [`octet_length(${column}) >= ${min}`, `octet_length(${column}) <= ${max}`],
});
const CHARACTERS_OR_BYTES = 'D1 counts characters and Postgres counts bytes, so Postgres refuses long non-ASCII text that D1 accepts';

const controls = (column: string): CheckSides => ({
  d1: [`no ASCII control characters(${column})`],
  postgres: [`no Unicode control characters(${column})`],
});
const optionalControls = (column: string, min: number, max: number): CheckSides => {
  const rule = (control: string) =>
    [`((length(${column}) <= ${max} and length(${column}) >= ${min} and no ${control} control characters(${column})) or ${column} is null)`];
  return { d1: rule('ASCII'), postgres: rule('Unicode') };
};
const C1_CONTROLS = 'both refuse U+0001 to U+001F and U+007F; a UTF-8 Postgres also refuses U+0080 to U+009F';

const idLength = (column: string): CheckSides => ({
  d1: [],
  postgres: [`octet_length(${column}) >= 1`, `octet_length(${column}) <= 128`],
});
const NO_LIMIT_ON_D1 = 'D1 has no length limit on this id; the application writes a SHA-256 hex digest';

const hash = (column: string): CheckSides => ({
  d1: [`length(${column}) = 64`],
  postgres: [`octet_length(${column}) >= 64`, `octet_length(${column}) <= 64`, `only characters(${column}, [0-9a-f])`],
});
const ANY_64_CHARACTERS = 'D1 accepts any 64 characters, Postgres only lower-case hex';

const uuidCharacters = (version: string, variant: string) =>
  `characters of checkout_request_id: 1-8 [0-9a-f], 9 [-], 10-13 [0-9a-f], 14 [-], ${version}, 19 [-], ${variant}, 24 [-], 25-36 [0-9a-f]`;

const different = (table: string, reason: string, sides: CheckSides): DifferentCheck => ({ table, reason, ...sides });

export const DIFFERENT_CHECKS: DifferentCheck[] = [
  different('identity_giving_checkout_continuations', 'D1 accepts any lower-case UUID, Postgres only version 4', {
    d1: [uuidCharacters('15-18 [0-9a-f]', '20-23 [0-9a-f]')],
    postgres: [uuidCharacters('15 [4], 16-18 [0-9a-f]', '20 [89ab], 21-23 [0-9a-f]')],
  }),
  different('onboarding_acknowledgements', 'D1 accepts any 19 characters, Postgres needs digits and separators in place', {
    d1: ['length(acknowledged_at) = 19'],
    postgres: [
      'characters of acknowledged_at: 1-4 [0-9], 5 [-], 6-7 [0-9], 8 [-], 9-10 [0-9], 11 [ ], 12-13 [0-9], 14 [:], 15-16 [0-9], 17 [:], 18-19 [0-9]',
      'octet_length(acknowledged_at) <= 19',
      'octet_length(acknowledged_at) >= 19',
      'only characters(acknowledged_at, [ -0-:])',
    ],
  }),
  different('person_merge_reassignment_journal', 'Postgres needs exactly "table.column"; D1 also accepts "a.b.c", "a..b" and "a.b."', {
    d1: [`instr(reference_key, '.') > 1`, 'only characters(reference_key, [.0-9_a-z])'],
    postgres: [String.raw`regex(reference_key, '^[a-z0-9_]+\.[a-z0-9_]+$')`],
  }),
  different('person_merge_risk_set_seals', ANY_64_CHARACTERS, hash('expected_preview_hash')),
  different('person_merge_risk_set_seals', ANY_64_CHARACTERS, hash('expected_risk_state_hash')),
  different('person_merge_risk_set_seals', ANY_64_CHARACTERS, hash('expected_resolution_case_hash')),
  different('person_merge_risk_set_seals', 'D1 has no CHECK on the version', {
    d1: [],
    postgres: ['expected_resolution_case_version >= 1', 'expected_resolution_case_version <= 2147483647'],
  }),
  different('person_merge_rollback_operations', 'Postgres does not limit the length, so it accepts years after 9999', {
    d1: ['UTC instant with milliseconds(expires_at)'],
    postgres: [`to_char(at time zone(cast(expires_at as timestamp with time zone), 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') = expires_at`],
  }),

  different('planning_center_external_evidence', NO_LIMIT_ON_D1, idLength('evidence_id')),
  different('planning_center_sync_receipts', NO_LIMIT_ON_D1, idLength('receipt_id')),
  different('planning_center_webhook_receipts', NO_LIMIT_ON_D1, idLength('receipt_id')),
  different('planning_center_connections', CHARACTERS_OR_BYTES, lengths('base_url', 12, 200)),
  different('planning_center_connections', CHARACTERS_OR_BYTES, lengths('last_error_code', 1, 128)),
  different('planning_center_external_evidence', CHARACTERS_OR_BYTES, lengths('external_event_id', 1, 256)),
  different('planning_center_external_evidence', CHARACTERS_OR_BYTES, lengths('provider_person_remove_id', 1, 128)),
  different('planning_center_merge_mapping_snapshots', CHARACTERS_OR_BYTES, lengths('provider_person_id', 1, 128)),
  different('planning_center_person_mappings', CHARACTERS_OR_BYTES, lengths('provider_person_id', 1, 128)),
  different('planning_center_sync_cursors', CHARACTERS_OR_BYTES, lengths('next_url', 1, 2048)),
  different('planning_center_sync_jobs', CHARACTERS_OR_BYTES, lengths('cursor', 1, 2048)),
  different('planning_center_sync_jobs', CHARACTERS_OR_BYTES, lengths('pending_cursor', 1, 2048)),
  different('planning_center_sync_jobs', CHARACTERS_OR_BYTES, lengths('last_error_code', 1, 128)),
  different('planning_center_webhook_receipts', CHARACTERS_OR_BYTES, lengths('delivery_id', 1, 256)),
  different('planning_center_webhook_receipts', CHARACTERS_OR_BYTES, lengths('event_type', 1, 128)),

  different('contact_points', C1_CONTROLS, controls('normalized_value')),
  different('contact_points', C1_CONTROLS, controls('display_value')),
  different('identity_observations', C1_CONTROLS, controls('source_key')),
  different('identity_observations', C1_CONTROLS, optionalControls('normalized_email', 3, 254)),
  different('identity_observations', C1_CONTROLS, optionalControls('normalized_name', 1, 512)),
  different('identity_observations', C1_CONTROLS, optionalControls('normalized_phone', 8, 16)),
  different('person_external_identities', C1_CONTROLS, controls('provider')),
  different('person_external_identities', C1_CONTROLS, controls('organization_id')),
  different('person_external_identities', C1_CONTROLS, controls('external_person_id')),
];

/**
 * Compares the CHECKs of each table present on both sides and returns one line for every problem: a difference
 * that is not listed above, or a listed rule that is not a difference (any more).
 */
export function checkProblems(
  d1: Map<string, string[]>,
  postgres: Map<string, string[]>,
  rulesOf: (checks: string[]) => string[],
  reviewed: Array<CheckSides & { table: string }> = [...SAME_CHECKS_SPELLED_DIFFERENTLY, ...DIFFERENT_CHECKS],
): string[] {
  const problems: string[] = [];
  const leftOver = new Set(reviewed);
  for (const [table, checks] of d1) {
    const d1Rules = rulesOf(checks);
    const postgresRules = rulesOf(postgres.get(table) ?? []);
    const only = {
      D1: new Set(d1Rules.filter((rule) => !postgresRules.includes(rule))),
      Postgres: new Set(postgresRules.filter((rule) => !d1Rules.includes(rule))),
    };
    for (const entry of reviewed.filter((candidate) => candidate.table === table)) {
      leftOver.delete(entry);
      let listed = entry.d1;
      if (!Array.isArray(listed)) {
        const { mentioning, fingerprint } = listed;
        listed = [...only.D1].filter((rule) => rule.includes(mentioning));
        const actual = fingerprintOfRules(listed);
        if (actual !== fingerprint) problems.push(`${table}: the D1 rules on ${mentioning} have fingerprint ${actual}, the list says ${fingerprint}`);
      }
      for (const [backend, rules] of [['D1', listed], ['Postgres', entry.postgres]] as const) {
        for (const rule of rules) {
          if (!only[backend].delete(rule)) problems.push(`${table}: listed as a rule only ${backend} has, but it is not: ${rule}`);
        }
      }
    }
    for (const backend of ['D1', 'Postgres'] as const) {
      for (const rule of only[backend]) problems.push(`${table}: only ${backend} has the rule: ${rule}`);
    }
  }
  for (const entry of leftOver) problems.push(`${entry.table}: listed as different, but it is not a shared table`);
  return problems.sort();
}
