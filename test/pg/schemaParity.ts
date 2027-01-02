import { readdirSync } from 'node:fs';

export type D1Column = {
  name: string;
  type: 'integer' | 'text' | 'real' | 'blob';
  nullable: boolean;
  defaultValue: string | null;
  identity: boolean;
};

export type D1Constraint = {
  kind: 'primary' | 'unique' | 'foreign';
  columns: string[];
  foreignTable?: string;
  foreignColumns?: string[];
  onDelete?: D1ReferentialAction;
  onUpdate?: D1ReferentialAction;
};

/** The expression inside one CHECK (...), with the column it was written on, or null for a table-level CHECK. */
export type D1Check = { column: string | null; expression: string };

export type D1ReferentialAction = 'no action' | 'restrict' | 'cascade' | 'set null' | 'set default';

export type D1Index = {
  name: string;
  table: string;
  columns: string[];
  unique: boolean;
  predicate: string | null;
};

export type D1Trigger = {
  name: string;
  table: string;
  timing: 'before' | 'after';
  event: 'insert' | 'update' | 'delete';
  when: string | null;
  bodyGuard: string | null;
  semanticGuard: string;
  abortMessage: string;
};

export type D1Schema = {
  tables: Map<string, { columns: Map<string, D1Column>; constraints: D1Constraint[]; checks: D1Check[] }>;
  indexes: Map<string, D1Index>;
  triggers: Map<string, D1Trigger>;
};

export function discoverD1MigrationFiles(directory = 'migrations'): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
}

function mapOutsideSqlQuotes(
  value: string,
  transform: (segment: string) => string,
  transformQuoted: (segment: string) => string = (segment) => segment,
): string {
  let result = '';
  let outsideStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const quote = value[i];
    if (quote !== "'" && quote !== '"') continue;
    result += transform(value.slice(outsideStart, i));
    const quotedStart = i;
    let closed = false;
    for (i += 1; i < value.length; i += 1) {
      if (value[i] !== quote) continue;
      if (value[i + 1] === quote) {
        i += 1;
        continue;
      }
      closed = true;
      break;
    }
    if (!closed) throw new Error('unterminated quoted value in index predicate');
    result += transformQuoted(value.slice(quotedStart, i + 1));
    outsideStart = i + 1;
  }
  return result + transform(value.slice(outsideStart));
}

function hasSingleOuterPair(value: string): boolean {
  if (!value.startsWith('(') || !value.endsWith(')')) return false;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote) {
      if (char === quote && value[i + 1] === quote) i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth === 0 && i < value.length - 1) return false;
    if (depth < 0) return false;
  }
  return !quote && depth === 0;
}

function redundantAtomPair(value: string): [number, number] | null {
  const stack: number[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote) {
      if (char === quote && value[i + 1] === quote) i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(') {
      stack.push(i);
      continue;
    }
    if (char !== ')') continue;
    const start = stack.pop();
    if (start === undefined) throw new Error('unbalanced index predicate parentheses');
    const before = value[start - 1] ?? '';
    const syntax = mapOutsideSqlQuotes(value.slice(start + 1, i), (segment) => segment, () => '');
    if (!/[A-Za-z0-9_\"]/.test(before) && !/\b(?:and|or)\b/i.test(syntax)) return [start, i];
  }
  if (quote) throw new Error('unterminated quoted value in index predicate');
  if (stack.length) throw new Error('unbalanced index predicate parentheses');
  return null;
}

/** Canonicalize equivalent SQLite/Postgres partial-index predicates. */
export function normalizeIndexPredicate(value: string | null): string | null {
  if (value === null) return null;
  let normalized = mapOutsideSqlQuotes(
    value.trim(),
    (segment) => segment
      .replaceAll(/::(?:text|character varying)/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*=\s*/g, '=')
      .toLowerCase(),
  );
  while (hasSingleOuterPair(normalized)) normalized = normalized.slice(1, -1).trim();
  // pg_get_expr parenthesizes each simple boolean atom. Remove only those
  // redundant atom wrappers; retain function calls and grouped AND/OR terms.
  let pair = redundantAtomPair(normalized);
  while (pair) {
    normalized = `${normalized.slice(0, pair[0])}${normalized.slice(pair[0] + 1, pair[1])}${normalized.slice(pair[1] + 1)}`;
    while (hasSingleOuterPair(normalized)) normalized = normalized.slice(1, -1).trim();
    pair = redundantAtomPair(normalized);
  }
  // PostgreSQL renders an IN-list as `= ANY (ARRAY[...])`. Treat that canonical
  // server spelling as the same predicate without changing quoted values.
  normalized = normalized.replace(
    /=any array\[((?:'(?:[^']|'')*'(?:,\s*)?)+)\]/gi,
    (_match, values: string) => ` in ${values.replace(/,\s+/g, ',')}`,
  );
  return normalized;
}

function identifier(value: string): string {
  const trimmed = value.trim();
  return (trimmed.startsWith('"') ? trimmed.slice(1, -1).replaceAll('""', '"') : trimmed).toLowerCase();
}

function stripLineComments(sql: string): string {
  let result = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];
    if (quote) {
      result += char;
      if (char === quote) {
        if (next === quote) {
          result += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      result += char;
      continue;
    }
    if (char === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      result += '\n';
      continue;
    }
    result += char;
  }
  return result;
}

function normalizeTriggerExpression(value: string): string {
  return mapOutsideSqlQuotes(
    value.trim(),
    (segment) => segment.replace(/\s+/g, ' ').toLowerCase(),
  ).replace(/\s+/g, ' ').trim();
}

function canonicalTriggerExpression(value: string): string {
  const tokens: string[] = [];
  for (let index = 0; index < value.length;) {
    const char = value[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === "'") {
      const start = index;
      for (index += 1; index < value.length;) {
        if (value[index] === "'" && value[index + 1] === "'") index += 2;
        else if (value[index] === "'") { index += 1; break; }
        else index += 1;
      }
      if (value[index - 1] !== "'") throw new Error('unterminated trigger guard string literal');
      tokens.push(value.slice(start, index));
      continue;
    }
    const word = value.slice(index).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (word) { tokens.push(word.toLowerCase()); index += word.length; continue; }
    const number = value.slice(index).match(/^\d+(?:\.\d+)?/)?.[0];
    if (number) { tokens.push(number); index += number.length; continue; }
    const operator = ['<>', '>=', '<=', '::'].find((candidate) => value.startsWith(candidate, index));
    if (operator) { tokens.push(operator); index += operator.length; continue; }
    if ('().,;=<>+-*'.includes(char)) { tokens.push(char); index += 1; continue; }
    throw new Error(`unsupported trigger guard token at: ${value.slice(index)}`);
  }
  const canonical: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens.slice(index, index + 4).join(' ') === 'is not distinct from') {
      canonical.push('is');
      index += 3;
    } else if (tokens.slice(index, index + 3).join(' ') === 'is distinct from') {
      canonical.push('is', 'not');
      index += 2;
    } else if (tokens[index] === '::' && tokens[index + 1] === 'text') {
      index += 1;
    } else {
      canonical.push(tokens[index]);
    }
  }
  return canonical.join(' ');
}

function triggerAbort(rawBody: string): Pick<D1Trigger, 'bodyGuard' | 'abortMessage'> {
  const body = rawBody.trim();
  const unconditional = body.match(
    /^SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'((?:[^']|'')*)'\s*\)\s*;?$/i,
  );
  if (unconditional) {
    return { bodyGuard: null, abortMessage: unconditional[1].replaceAll("''", "'") };
  }
  const guarded = body.match(
    /^SELECT\s+CASE\s+WHEN\s+([\s\S]+?)\s+THEN\s+RAISE\s*\(\s*ABORT\s*,\s*'((?:[^']|'')*)'\s*\)\s+END\s*;?$/i,
  );
  if (guarded) {
    return {
      bodyGuard: normalizeTriggerExpression(guarded[1]),
      abortMessage: guarded[2].replaceAll("''", "'"),
    };
  }
  throw new Error(`unsupported trigger body: ${body}`);
}

type SemanticBindingBumpContract = {
  table: string;
  event: string;
  when: string;
  body: string;
};

const semanticBindingBumpContracts = new Map<string, SemanticBindingBumpContract>([
  ['person_merge_semantic_binding_people_stripe_bump', {
    table: 'people',
    event: 'update of stripe_customer_id',
    when: 'new . stripe_customer_id is not old . stripe_customer_id',
    body: 'update people set merge_stripe_customer_binding_version = old . merge_stripe_customer_binding_version + 1 where id = new . id',
  }],
  ['person_merge_semantic_binding_people_calendar_bump', {
    table: 'people',
    event: 'update of calendar_token',
    when: 'new . calendar_token is not old . calendar_token',
    body: 'update people set merge_calendar_binding_version = old . merge_calendar_binding_version + 1 where id = new . id',
  }],
  ['person_merge_semantic_binding_external_identity_bump', {
    table: 'person_external_identities',
    event: 'update of provider , organization_id , external_person_id',
    when: 'new . provider is not old . provider or new . organization_id is not old . organization_id or new . external_person_id is not old . external_person_id',
    body: 'update person_external_identities set merge_binding_version = old . merge_binding_version + 1 where id = new . id',
  }],
  ['person_merge_semantic_binding_learning_identity_bump', {
    table: 'learning_identity_links',
    event: 'update of connection_id , external_user_id',
    when: 'new . connection_id is not old . connection_id or new . external_user_id is not old . external_user_id',
    body: 'update learning_identity_links set merge_binding_version = old . merge_binding_version + 1 where id = new . id',
  }],
  ['person_merge_semantic_binding_canonical_key_bump', {
    table: 'identity_person_canonical_keys',
    event: 'update of legacy_email_key , normalized_name_key , normalization_version',
    when: 'new . legacy_email_key is not old . legacy_email_key or new . normalized_name_key is not old . normalized_name_key or new . normalization_version is not old . normalization_version',
    body: 'update identity_person_canonical_keys set merge_binding_version = old . merge_binding_version + 1 where person_id = new . person_id',
  }],
]);

function assertSemanticBindingBumpContract(
  name: string,
  parsed: RegExpMatchArray,
  when: string | null,
): void {
  const contract = semanticBindingBumpContracts.get(name);
  if (!contract) return;
  const body = parsed[6].trim().replace(/;\s*$/u, '');
  const valid = parsed[2].toLowerCase() === 'after'
    && canonicalTriggerExpression(parsed[3]) === contract.event
    && identifier(parsed[4]) === contract.table
    && (when === null ? null : canonicalTriggerExpression(when)) === contract.when
    && canonicalTriggerExpression(body) === contract.body;
  if (!valid) throw new Error(`unsupported semantic binding lifecycle trigger: ${name}`);
}

/** They close an open invitation. test/support/signinInvitationSuite.ts runs each one on both databases. */
export const closesInvitation = (name: string) => name.startsWith('identity_invitations_') && name !== 'identity_invitations_final';

function parseTrigger(statement: string): D1Trigger {
  const parsed = statement.match(
    /^CREATE\s+TRIGGER\s+(\S+)\s+(BEFORE|AFTER)\s+(INSERT|UPDATE(?:\s+OF\s+[\w\s,]+)?|DELETE)\s+ON\s+(\S+)(?:\s+FOR\s+EACH\s+ROW)?(?:\s+WHEN\s+([\s\S]+?))?\s+BEGIN\s+([\s\S]*)\s+END\s*;$/i,
  );
  if (!parsed) throw new Error(`unsupported trigger definition: ${statement}`);
  const when = parsed[5] ? normalizeTriggerExpression(parsed[5]) : null;
  // This lifecycle trigger performs an INSERT rather than rejecting a write.
  // It has dedicated D1/Postgres behavior tests and is excluded from the
  // abort-trigger parity comparison, whose model intentionally describes only
  // RAISE/EXCEPTION guards.
  const triggerName = identifier(parsed[1]);
  const semanticBindingBump = semanticBindingBumpContracts.has(triggerName);
  if (identifier(parsed[1]) === 'campus_membership_after_person_insert'
    || identifier(parsed[1]).startsWith('identity_person_canonical_keys_')
    || closesInvitation(triggerName)
    || semanticBindingBump
    || identifier(parsed[1]) === 'identity_recovery_notification_outbox_insert_receipt'
    || identifier(parsed[1]) === 'identity_recovery_notification_outbox_transition_receipt'
    || identifier(parsed[1]) === 'person_merge_operations_risk_set_snapshot'
    || identifier(parsed[1]) === 'planning_center_merge_mapping_snapshot') {
    if (identifier(parsed[1]) === 'campus_membership_after_person_insert'
      && !/^INSERT\s+OR\s+IGNORE\s+INTO\s+campus_memberships\b/i.test(parsed[6].trim())) {
      throw new Error(`unsupported lifecycle trigger body: ${parsed[6].trim()}`);
    }
    if (semanticBindingBump) assertSemanticBindingBumpContract(triggerName, parsed, when);
    if (identifier(parsed[1]) === 'planning_center_merge_mapping_snapshot'
      && !/^INSERT\s+INTO\s+planning_center_merge_mapping_snapshots\b/i.test(parsed[6].trim())) {
      throw new Error(`unsupported lifecycle trigger body: ${parsed[6].trim()}`);
    }
    if (closesInvitation(triggerName) && !/^UPDATE\s+identity_invitations\s+SET\s+state='closed'/i.test(parsed[6].trim())) {
      throw new Error(`unsupported lifecycle trigger body: ${parsed[6].trim()}`);
    }
    const semantic = closesInvitation(triggerName)
      ? 'open invitation closed side effect'
      : identifier(parsed[1]) === 'campus_membership_after_person_insert'
      ? 'campus membership side effect'
      : semanticBindingBump
        ? 'person merge semantic binding generation side effect'
      : identifier(parsed[1]).startsWith('identity_recovery_notification_outbox_')
        ? 'identity recovery notification receipt side effect'
        : identifier(parsed[1]) === 'person_merge_operations_risk_set_snapshot'
          ? 'person merge risk set snapshot side effect'
          : identifier(parsed[1]) === 'planning_center_merge_mapping_snapshot'
            ? 'planning center merge mapping snapshot side effect'
          : 'identity canonical key side effect';
    return {
      name: identifier(parsed[1]),
      table: identifier(parsed[4]),
      timing: parsed[2].toLowerCase() as D1Trigger['timing'],
      event: parsed[3].toLowerCase().split(/\s+/)[0] as D1Trigger['event'],
      when,
      bodyGuard: null,
      semanticGuard: semantic,
      abortMessage: semantic,
    };
  }
  const effect = triggerAbort(parsed[6]);
  const conditions = [when, effect.bodyGuard]
    .filter((condition): condition is string => condition !== null)
    .map(canonicalTriggerExpression);
  return {
    name: identifier(parsed[1]),
    table: identifier(parsed[4]),
    timing: parsed[2].toLowerCase() as D1Trigger['timing'],
    event: parsed[3].toLowerCase().split(/\s+/)[0] as D1Trigger['event'],
    when,
    ...effect,
    semanticGuard: conditions.length === 0
      ? 'true'
      : conditions.length === 1
        ? conditions[0]
        : conditions.map((condition) => `( ${condition} )`).join(' and '),
  };
}

function triggerStatementEnd(sql: string, start: number): number {
    let quote: "'" | '"' | null = null;
    let sawBegin = false;
    let caseDepth = 0;
    for (let index = start; index < sql.length;) {
      const char = sql[index];
      if (quote) {
        if (char === quote && sql[index + 1] === quote) index += 2;
        else if (char === quote) { quote = null; index += 1; }
        else index += 1;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        index += 1;
        continue;
      }
      const token = sql.slice(index).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
      if (!token) { index += 1; continue; }
      const keyword = token.toLowerCase();
      index += token.length;
      if (!sawBegin) {
        if (keyword === 'begin') sawBegin = true;
        continue;
      }
      if (keyword === 'case') {
        caseDepth += 1;
        continue;
      }
      if (keyword !== 'end') continue;
      if (caseDepth > 0) {
        caseDepth -= 1;
        continue;
      }
      while (/\s/.test(sql[index] ?? '')) index += 1;
      if (sql[index] !== ';') throw new Error(`unsupported trigger definition: ${sql.slice(start, index)}`);
      return index + 1;
    }
    if (!sawBegin || quote || caseDepth !== 0) {
      throw new Error(`unterminated trigger definition: ${sql.slice(start)}`);
    }
    throw new Error(`unterminated trigger definition: ${sql.slice(start)}`);
}

function splitSchemaSql(sql: string): string[] {
  const statements: string[] = [];
  for (let cursor = 0; cursor < sql.length;) {
    while (/\s/.test(sql[cursor] ?? '')) cursor += 1;
    if (cursor >= sql.length) break;
    if (/^CREATE\s+TRIGGER\b/i.test(sql.slice(cursor))) {
      const end = triggerStatementEnd(sql, cursor);
      statements.push(sql.slice(cursor, end).trim());
      cursor = end;
      continue;
    }

    const start = cursor;
    let depth = 0;
    let quote: "'" | '"' | null = null;
    for (; cursor < sql.length; cursor += 1) {
      const char = sql[cursor];
      if (quote) {
        if (char === quote && sql[cursor + 1] === quote) cursor += 1;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === "'" || char === '"') quote = char;
      else if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      else if (char === ';' && depth === 0) break;
      if (depth < 0) throw new Error(`unbalanced schema SQL: ${sql.slice(start, cursor + 1)}`);
    }
    if (quote || depth !== 0) throw new Error(`unbalanced schema SQL: ${sql.slice(start)}`);
    const statement = sql.slice(start, cursor).trim();
    if (statement) statements.push(statement);
    if (sql[cursor] === ';') cursor += 1;
  }
  return statements;
}

function splitSql(sql: string, delimiter: ',' | ';'): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];
    if (quote) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === '(') {
      depth += 1;
      current += char;
    } else if (char === ')') {
      depth -= 1;
      current += char;
    } else if (char === delimiter && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (quote || depth !== 0) throw new Error('unbalanced SQL while parsing D1 migrations');
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function identifiers(value: string): string[] {
  return splitSql(value, ',').map(identifier);
}

function normalizeDefault(raw: string | null): string | null {
  if (raw === null) return null;
  let value = raw.trim();
  while (value.startsWith('(') && value.endsWith(')')) value = value.slice(1, -1).trim();
  if (/^datetime\s*\(\s*'now'\s*\)$/i.test(value)) return 'utc-now';
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value.toLowerCase();
}

function defaultExpression(tail: string): string | null {
  const match = /\bDEFAULT\b/i.exec(tail);
  if (!match) return null;
  let i = match.index + match[0].length;
  while (/\s/.test(tail[i] ?? '')) i += 1;
  const start = i;
  if (tail[i] === '(') {
    let depth = 0;
    let quote = false;
    for (; i < tail.length; i += 1) {
      const char = tail[i];
      if (char === "'") {
        if (quote && tail[i + 1] === "'") i += 1;
        else quote = !quote;
      } else if (!quote && char === '(') depth += 1;
      else if (!quote && char === ')' && --depth === 0) return tail.slice(start, i + 1);
    }
    throw new Error(`unbalanced DEFAULT expression: ${tail}`);
  }
  if (tail[i] === "'") {
    i += 1;
    while (i < tail.length) {
      if (tail[i] === "'" && tail[i + 1] === "'") i += 2;
      else if (tail[i] === "'") return tail.slice(start, i + 1);
      else i += 1;
    }
    throw new Error(`unterminated DEFAULT string: ${tail}`);
  }
  while (i < tail.length && !/\s|,/.test(tail[i])) i += 1;
  return tail.slice(start, i);
}

function topLevelSqlWords(value: string, context: string): string[] {
  const words: string[] = [];
  let depth = 0;
  for (let index = 0; index < value.length;) {
    const char = value[index];
    const next = value[index + 1];
    if (char === "'" || char === '"') {
      const quote = char;
      let closed = false;
      for (index += 1; index < value.length;) {
        if (value[index] === quote && value[index + 1] === quote) index += 2;
        else if (value[index] === quote) { index += 1; closed = true; break; }
        else index += 1;
      }
      if (!closed) throw new Error(`unterminated quoted value in ${context}`);
      continue;
    }
    if (char === '-' && next === '-') {
      index += 2;
      while (index < value.length && value[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      let commentDepth = 1;
      for (index += 2; index < value.length && commentDepth > 0;) {
        if (value[index] === '/' && value[index + 1] === '*') { commentDepth += 1; index += 2; }
        else if (value[index] === '*' && value[index + 1] === '/') { commentDepth -= 1; index += 2; }
        else index += 1;
      }
      if (commentDepth !== 0) throw new Error(`unterminated block comment in ${context}`);
      continue;
    }
    if (char === '(') { depth += 1; index += 1; continue; }
    if (char === ')') {
      if (depth === 0) throw new Error(`unbalanced parentheses in ${context}`);
      depth -= 1;
      index += 1;
      continue;
    }
    const word = value.slice(index).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (word) {
      if (depth === 0) words.push(word.toLowerCase());
      index += word.length;
      continue;
    }
    index += 1;
  }
  if (depth !== 0) throw new Error(`unbalanced parentheses in ${context}`);
  return words;
}

function referentialActions(tail: string): Pick<D1Constraint, 'onDelete' | 'onUpdate'> {
  const actions: { onDelete: D1ReferentialAction; onUpdate: D1ReferentialAction } = {
    onDelete: 'no action',
    onUpdate: 'no action',
  };
  const seen = new Set<'delete' | 'update'>();
  const words = topLevelSqlWords(tail, 'foreign-key action');
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] !== 'on' || !['delete', 'update'].includes(words[index + 1] ?? '')) continue;
    const event = words[index + 1] as 'delete' | 'update';
    if (seen.has(event)) throw new Error(`duplicate ON ${event.toUpperCase()} foreign-key action`);
    seen.add(event);
    let action: D1ReferentialAction;
    if (['restrict', 'cascade'].includes(words[index + 2] ?? '')) {
      action = words[index + 2] as D1ReferentialAction;
      index += 2;
    } else if (words[index + 2] === 'no' && words[index + 3] === 'action') {
      action = 'no action';
      index += 3;
    } else if (words[index + 2] === 'set' && ['null', 'default'].includes(words[index + 3] ?? '')) {
      action = `set ${words[index + 3]}` as D1ReferentialAction;
      index += 3;
    } else {
      throw new Error(`unsupported ON ${event.toUpperCase()} foreign-key action`);
    }
    if (event === 'delete') actions.onDelete = action;
    else actions.onUpdate = action;
  }
  return actions;
}

function parseColumn(entry: string): { column: D1Column; constraints: D1Constraint[] } | null {
  const match = entry.match(/^((?:"(?:[^"]|"")+")|[A-Za-z_]\w*)\s+(INTEGER|TEXT|REAL|BLOB)\b([\s\S]*)$/i);
  if (!match) return null;
  const name = identifier(match[1]);
  const type = match[2].toLowerCase() as D1Column['type'];
  const tail = match[3];
  const primary = /\bPRIMARY\s+KEY\b/i.test(tail);
  const constraints: D1Constraint[] = [];
  if (primary) constraints.push({ kind: 'primary', columns: [name] });
  if (/\bUNIQUE\b/i.test(tail)) constraints.push({ kind: 'unique', columns: [name] });
  const foreign = tail.match(/\bREFERENCES\s+((?:"(?:[^"]|"")+")|[A-Za-z_]\w*)\s*\(([^)]+)\)([\s\S]*)/i);
  if (foreign) {
    constraints.push({
      kind: 'foreign',
      columns: [name],
      foreignTable: identifier(foreign[1]),
      foreignColumns: identifiers(foreign[2]),
      ...referentialActions(foreign[3]),
    });
  }
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const singletonPrimary = name === 'singleton_id' && new RegExp(
    `\\bCHECK\\s*\\(\\s*"?${escapedName}"?\\s*=\\s*[+-]?\\d+\\s*\\)`,
    'i',
  ).test(tail);
  return {
    column: {
      name,
      type,
      nullable: !primary && !hasTopLevelNotNull(tail),
      defaultValue: normalizeDefault(defaultExpression(tail)),
      // SQLite aliases a plain INTEGER PRIMARY KEY to rowid, but shared-key
      // one-to-one rows and fixed singleton sentinels are application supplied.
      // PostgreSQL correctly models those as ordinary integer PKs, not identity
      // columns, so keep that semantic distinction in the parity model.
      identity: type === 'integer' && primary && !foreign && !singletonPrimary,
    },
    constraints,
  };
}

/** Every CHECK expression written at the top level of a column or table entry. */
function checkExpressions(entry: string): string[] {
  const expressions: string[] = [];
  let depth = 0;
  let start: number | null = null;
  for (let index = 0; index < entry.length; index += 1) {
    const char = entry[index];
    if (char === "'" || char === '"') {
      for (index += 1; index < entry.length; index += 1) {
        if (entry[index] !== char) continue;
        if (entry[index + 1] !== char) break;
        index += 1;
      }
      continue;
    }
    if (char === '(') {
      if (depth === 0 && /\bCHECK\s*$/i.test(entry.slice(0, index))) start = index + 1;
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0 && start !== null) {
        expressions.push(entry.slice(start, index).trim());
        start = null;
      }
    }
  }
  const written = topLevelSqlWords(entry, 'CHECK constraint').filter((word) => word === 'check').length;
  if (written !== expressions.length) throw new Error(`cannot read every CHECK of: ${entry}`);
  return expressions;
}

function hasTopLevelNotNull(value: string): boolean {
  const words = topLevelSqlWords(value, 'column constraint');
  return words.some((word, index) => word === 'not' && words[index + 1] === 'null');
}

function parseTableConstraint(entry: string): D1Constraint | null {
  const primary = entry.match(/^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i);
  if (primary) return { kind: 'primary', columns: identifiers(primary[1]) };
  const unique = entry.match(/^(?:CONSTRAINT\s+\S+\s+)?UNIQUE\s*\(([^)]+)\)/i);
  if (unique) return { kind: 'unique', columns: identifiers(unique[1]) };
  const foreign = entry.match(/^(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+(\S+)\s*\(([^)]+)\)([\s\S]*)/i);
  if (foreign) {
    return {
      kind: 'foreign',
      columns: identifiers(foreign[1]),
      foreignTable: identifier(foreign[2]),
      foreignColumns: identifiers(foreign[3]),
      ...referentialActions(foreign[4]),
    };
  }
  return null;
}

export function parseFinalD1Schema(sources: string[]): D1Schema {
  const schema: D1Schema = { tables: new Map(), indexes: new Map(), triggers: new Map() };
  // Preserve migration statement order. Trigger bodies contain semicolons, so
  // the schema scanner treats outer BEGIN/END as one statement without moving
  // trigger DDL ahead of intervening DROP or table rebuild statements.
  const statements = sources.flatMap((source) => splitSchemaSql(stripLineComments(source)));

  for (const statement of statements) {
    if (/^CREATE\s+TRIGGER\b/i.test(statement)) {
      const trigger = parseTrigger(statement);
      if (schema.triggers.has(trigger.name)) throw new Error(`duplicate trigger: ${trigger.name}`);
      if (!schema.tables.has(trigger.table)) {
        throw new Error(`trigger ${trigger.name} targets missing table ${trigger.table}`);
      }
      schema.triggers.set(trigger.name, trigger);
      continue;
    }

    const dropTrigger = statement.match(/^DROP\s+TRIGGER(\s+IF\s+EXISTS)?\s+(\S+)$/i);
    if (dropTrigger) {
      const name = identifier(dropTrigger[2]);
      if (!dropTrigger[1] && !schema.triggers.has(name)) throw new Error(`cannot drop missing trigger ${name}`);
      schema.triggers.delete(name);
      continue;
    }

    // Scratch copies used by SQLite table rebuilds (0042+). They are dropped again
    // in the same migration, so they never reach the final schema being modelled.
    if (/^CREATE\s+TABLE\s+_locale_bak_\w+\s+AS\s+SELECT\b/i.test(statement)) continue;

    const dropColumn = statement.match(/^ALTER\s+TABLE\s+(\S+)\s+DROP\s+COLUMN\s+(\S+)$/i);
    if (dropColumn) {
      const tableName = identifier(dropColumn[1]);
      const columnName = identifier(dropColumn[2]);
      const table = schema.tables.get(tableName);
      if (!table?.columns.delete(columnName)) throw new Error(`cannot drop missing column ${tableName}.${columnName}`);
      // SQLite refuses to drop a key column, so the model does too; only a plain or
      // foreign-key column (with its own CHECK) can go.
      if (table.constraints.some((c) => c.kind !== 'foreign' && c.columns.includes(columnName))) {
        throw new Error(`cannot drop key column ${tableName}.${columnName}`);
      }
      table.constraints = table.constraints.filter((constraint) => !constraint.columns.includes(columnName));
      // A CHECK on the column itself goes with it. SQLite refuses the drop while any other CHECK names the column.
      table.checks = table.checks.filter((check) => check.column !== columnName);
      const naming = table.checks.find((check) => new RegExp(`\\b${columnName}\\b`, 'i').test(check.expression));
      if (naming) throw new Error(`cannot drop column ${tableName}.${columnName} used in CHECK (${naming.expression})`);
      for (const [name, index] of schema.indexes) {
        if (index.table === tableName && index.columns.includes(columnName)) {
          throw new Error(`cannot drop indexed column ${tableName}.${columnName} (${name})`);
        }
      }
      continue;
    }

    const createTable = statement.match(
      /^CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(\S+)\s*\(([\s\S]*)\)(?:\s+(WITHOUT\s+ROWID))?$/i,
    );
    if (createTable) {
      const name = identifier(createTable[1]);
      const table = { columns: new Map<string, D1Column>(), constraints: [] as D1Constraint[], checks: [] as D1Check[] };
      for (const entry of splitSql(createTable[2], ',')) {
        const parsed = parseColumn(entry);
        if (parsed) {
          table.columns.set(parsed.column.name, parsed.column);
          table.constraints.push(...parsed.constraints);
          const column = parsed.column.name;
          table.checks.push(...checkExpressions(entry).map((expression) => ({ column, expression })));
          continue;
        }
        table.checks.push(...checkExpressions(entry).map((expression) => ({ column: null, expression })));
        const constraint = parseTableConstraint(entry);
        if (constraint) table.constraints.push(constraint);
        else if (!/^(?:CONSTRAINT\s+\S+\s+)?CHECK\b/i.test(entry)) {
          throw new Error(`unsupported table entry in ${name}: ${entry}`);
        }
      }
      if (createTable[3]) {
        for (const column of table.columns.values()) column.identity = false;
      }
      schema.tables.set(name, table);
      continue;
    }

    const addColumn = statement.match(/^ALTER\s+TABLE\s+(\S+)\s+ADD\s+COLUMN\s+([\s\S]+)$/i);
    if (addColumn) {
      const tableName = identifier(addColumn[1]);
      const table = schema.tables.get(tableName);
      const parsed = parseColumn(addColumn[2]);
      if (!table || !parsed) throw new Error(`cannot apply ADD COLUMN to ${tableName}: ${statement}`);
      table.columns.set(parsed.column.name, parsed.column);
      table.constraints.push(...parsed.constraints);
      table.checks.push(...checkExpressions(addColumn[2]).map((expression) => ({ column: parsed.column.name, expression })));
      continue;
    }

    const dropTable = statement.match(/^DROP\s+TABLE(?:\s+IF\s+EXISTS)?\s+(\S+)$/i);
    if (dropTable) {
      const tableName = identifier(dropTable[1]);
      schema.tables.delete(tableName);
      for (const [name, index] of schema.indexes) {
        if (index.table === tableName) schema.indexes.delete(name);
      }
      for (const [name, trigger] of schema.triggers) {
        if (trigger.table === tableName) schema.triggers.delete(name);
      }
      continue;
    }

    const renameTable = statement.match(/^ALTER\s+TABLE\s+(\S+)\s+RENAME\s+TO\s+(\S+)$/i);
    if (renameTable) {
      const from = identifier(renameTable[1]);
      const to = identifier(renameTable[2]);
      const table = schema.tables.get(from);
      if (!table) throw new Error(`cannot rename missing table ${from}`);
      schema.tables.delete(from);
      schema.tables.set(to, table);
      for (const index of schema.indexes.values()) {
        if (index.table === from) index.table = to;
      }
      for (const trigger of schema.triggers.values()) {
        if (trigger.table === from) trigger.table = to;
      }
      continue;
    }

    const createIndex = statement.match(
      /^CREATE\s+(UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+(\S+)\s+ON\s+(\S+)\s*\(([^)]+)\)(?:\s+WHERE\s+([\s\S]+))?$/i,
    );
    if (createIndex) {
      const name = identifier(createIndex[2]);
      schema.indexes.set(name, {
        name,
        table: identifier(createIndex[3]),
        columns: identifiers(createIndex[4]),
        unique: Boolean(createIndex[1]),
        predicate: createIndex[5]?.replace(/\s+/g, ' ').trim() ?? null,
      });
      continue;
    }

    const dropIndex = statement.match(/^DROP\s+INDEX(\s+IF\s+EXISTS)?\s+(\S+)$/i);
    if (dropIndex) {
      const name = identifier(dropIndex[2]);
      if (!dropIndex[1] && !schema.indexes.has(name)) {
        throw new Error(`cannot drop missing index ${name}`);
      }
      schema.indexes.delete(name);
      continue;
    }

    // Read-only query factoring for the closed 0033 merge guard namespace.
    if (/^CREATE\s+VIEW\s+person_merge_(?:operation_sides|live_[a-z_]+)\s+AS\s+SELECT\b/i.test(statement)) {
      continue;
    }

    // Data-copy statements used by SQLite table rebuilds are intentionally
    // ignored. Any unrecognized schema-affecting statement must stop parity
    // analysis so a future migration cannot silently disappear from the model.
    if (/^(?:CREATE|ALTER|DROP)\b/i.test(statement)) {
      throw new Error(`unsupported schema DDL: ${statement}`);
    }
  }
  for (const trigger of schema.triggers.values()) {
    if (!schema.tables.has(trigger.table)) {
      throw new Error(`trigger ${trigger.name} targets missing table ${trigger.table}`);
    }
  }
  return schema;
}
