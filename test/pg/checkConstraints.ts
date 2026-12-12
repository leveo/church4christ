// Reads a CHECK expression as SQLite (the migration text) or Postgres (pg_get_expr) writes it and reduces it to
// one canonical form, so the two schemas can be compared by what a CHECK allows instead of how it is printed.

export type CheckExpression =
  | { kind: 'and' | 'or'; items: CheckExpression[] }
  | { kind: 'not'; item: CheckExpression }
  | { kind: 'compare'; operator: string; left: CheckExpression; right: CheckExpression }
  | { kind: 'in'; value: CheckExpression; options: CheckExpression[] }
  | { kind: 'is'; value: CheckExpression; target: 'null' | 'true' | 'false' }
  | { kind: 'call'; name: string; args: CheckExpression[] }
  | { kind: 'case'; branches: Array<[CheckExpression, CheckExpression]>; otherwise: CheckExpression | null }
  | { kind: 'cast'; value: CheckExpression; type: string }
  | { kind: 'name'; name: string }
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number };

type Token = { type: 'word' | 'quoted' | 'text' | 'number' | 'symbol'; value: string };

const SYMBOLS = ['#>>', '->>', '!~~', '->', '<>', '!=', '>=', '<=', '::', '||', '~~', '!~', '=', '<', '>', '~', '(', ')', '[', ']', ',', '+', '-', '*', '/', '%'];

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  for (let index = 0; index < sql.length;) {
    const rest = sql.slice(index);
    const space = rest.match(/^\s+/)?.[0];
    if (space) { index += space.length; continue; }
    const quoted = rest.match(/^'((?:[^']|'')*)'/) ?? rest.match(/^"((?:[^"]|"")*)"/);
    if (quoted) {
      const text = quoted[0].startsWith("'");
      tokens.push({
        type: text ? 'text' : 'quoted',
        value: text ? quoted[1].replaceAll("''", "'") : quoted[1].replaceAll('""', '"').toLowerCase(),
      });
      index += quoted[0].length;
      continue;
    }
    const number = rest.match(/^\d+(?:\.\d+)?/)?.[0];
    if (number) { tokens.push({ type: 'number', value: number }); index += number.length; continue; }
    const word = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
    if (word) { tokens.push({ type: 'word', value: word.toLowerCase() }); index += word.length; continue; }
    const symbol = SYMBOLS.find((candidate) => rest.startsWith(candidate));
    if (!symbol) throw new Error(`unsupported CHECK token at: ${rest.slice(0, 40)}`);
    tokens.push({ type: 'symbol', value: symbol });
    index += symbol.length;
  }
  return tokens;
}

const not = (item: CheckExpression): CheckExpression => ({ kind: 'not', item });

/** Anything outside this grammar throws, so a new kind of CHECK cannot be compared wrongly in silence. */
export function parseCheck(sql: string): CheckExpression {
  const tokens = tokenize(sql);
  let index = 0;
  const fail = (): never => {
    throw new Error(`unsupported CHECK syntax at "${tokens.slice(index, index + 4).map((token) => token.value).join(' ')}" in: ${sql}`);
  };
  const at = (...values: string[]) => values.every((value, offset) => {
    const token = tokens[index + offset];
    return token !== undefined && (token.type === 'word' || token.type === 'symbol') && token.value === value;
  });
  const take = (...values: string[]) => {
    if (!at(...values)) return false;
    index += values.length;
    return true;
  };
  const expect = (...values: string[]) => { if (!take(...values)) fail(); };
  const list = (end: string): CheckExpression[] => {
    const items: CheckExpression[] = [];
    if (take(end)) return items;
    do items.push(or()); while (take(','));
    expect(end);
    return items;
  };

  function or(): CheckExpression {
    const items = [and()];
    while (take('or')) items.push(and());
    return items.length === 1 ? items[0] : { kind: 'or', items };
  }
  function and(): CheckExpression {
    const items = [negation()];
    while (take('and')) items.push(negation());
    return items.length === 1 ? items[0] : { kind: 'and', items };
  }
  function negation(): CheckExpression {
    return take('not') ? not(negation()) : equality();
  }
  // SQLite binds =, <>, IS, IN, LIKE and GLOB looser than <, <=, > and >=. Postgres prints parentheses instead.
  function equality(): CheckExpression {
    let left = ordering();
    for (;;) {
      const operator = ['=', '<>', '!='].find((candidate) => take(candidate));
      if (operator) {
        const equal = operator === '=';
        if (take('any') || take('all')) {
          if (tokens[index - 1].value !== (equal ? 'any' : 'all')) fail();
          expect('(', 'array', '[');
          const options = list(']');
          expect(')');
          const within: CheckExpression = { kind: 'in', value: left, options };
          left = equal ? within : not(within);
          continue;
        }
        const comparison: CheckExpression = { kind: 'compare', operator: '=', left, right: ordering() };
        left = equal ? comparison : not(comparison);
        continue;
      }
      if (take('is')) {
        const negated = take('not');
        const target = (['null', 'true', 'false'] as const).find((candidate) => take(candidate));
        if (!target) return fail();
        const test: CheckExpression = { kind: 'is', value: left, target };
        left = negated ? not(test) : test;
        continue;
      }
      const negated = at('not') && ['in', 'between', 'like', 'glob'].includes(tokens[index + 1]?.value) && take('not');
      let test: CheckExpression;
      if (take('in')) {
        expect('(');
        test = { kind: 'in', value: left, options: list(')') };
      } else if (take('between')) {
        const low = ordering();
        expect('and');
        test = { kind: 'and', items: [
          { kind: 'compare', operator: '>=', left, right: low },
          { kind: 'compare', operator: '<=', left, right: ordering() },
        ] };
      } else {
        const match = ['like', 'glob', '~~', '!~~', '~', '!~'].find((candidate) => take(candidate));
        if (!match) return left;
        const name = { '~~': 'postgres_like', like: 'sqlite_like', glob: 'glob', '~': 'regex' }[match.replace('!', '')]!;
        test = { kind: 'call', name, args: [left, ordering()] };
        if (match.startsWith('!')) test = not(test);
      }
      left = negated ? not(test) : test;
    }
  }
  function ordering(): CheckExpression {
    let left = additive();
    for (;;) {
      const operator = ['>=', '<=', '>', '<'].find((candidate) => take(candidate));
      if (!operator) return left;
      left = { kind: 'compare', operator, left, right: additive() };
    }
  }
  function binary(operators: string[], operand: () => CheckExpression): CheckExpression {
    let left = operand();
    for (;;) {
      const operator = operators.find((candidate) => take(candidate));
      if (!operator) return left;
      left = { kind: 'call', name: operator, args: [left, operand()] };
    }
  }
  function additive(): CheckExpression { return binary(['+', '-'], () => binary(['*', '/', '%'], joined)); }
  function joined(): CheckExpression { return binary(['||', '->>', '->', '#>>'], postfix); }
  function postfix(): CheckExpression {
    let value = primary();
    for (;;) {
      if (take('::')) value = { kind: 'cast', value, type: typeName() };
      else if (take('at', 'time', 'zone')) value = { kind: 'call', name: 'at time zone', args: [value, primary()] };
      else return value;
    }
  }
  function typeName(): string {
    const words: string[] = [];
    const known = ['double', 'precision', 'timestamp', 'without', 'with', 'time', 'zone', 'text', 'integer', 'bigint', 'jsonb', 'interval', 'blob'];
    while (tokens[index]?.type === 'word' && known.includes(tokens[index].value)) {
      words.push(tokens[index].value);
      index += 1;
    }
    if (words.length === 0) fail();
    if (take('[', ']')) words.push('[]');
    return words.join(' ');
  }
  function primary(): CheckExpression {
    const token = tokens[index];
    if (!token) return fail();
    if (take('-')) {
      const value = primary();
      return value.kind === 'number' ? { kind: 'number', value: -value.value } : fail();
    }
    if (take('(')) {
      const inner = or();
      expect(')');
      return inner;
    }
    if (take('case')) {
      const branches: Array<[CheckExpression, CheckExpression]> = [];
      while (take('when')) {
        const condition = or();
        expect('then');
        branches.push([condition, or()]);
      }
      const otherwise = take('else') ? or() : null;
      expect('end');
      return branches.length > 0 ? { kind: 'case', branches, otherwise } : fail();
    }
    if (take('cast')) {
      expect('(');
      const value = or();
      expect('as');
      const type = typeName();
      expect(')');
      return { kind: 'cast', value, type };
    }
    if (take('trim', '(', 'both', 'from') || take('position', '(') || take('substring', '(')) {
      // The three functions Postgres prints in SQL-standard form.
      const standard = tokens.slice(0, index).findLast((item) => ['trim', 'position', 'substring'].includes(item.value))!.value;
      const first = standard === 'position' ? ordering() : or();
      if (standard === 'trim') { expect(')'); return { kind: 'call', name: 'trim', args: [first] }; }
      expect(standard === 'position' ? 'in' : 'from');
      const second = or();
      expect(')');
      return standard === 'position'
        ? { kind: 'call', name: 'instr', args: [second, first] }
        : { kind: 'call', name: 'substr', args: [first, second] };
    }
    index += 1;
    if (token.type === 'text') return { kind: 'text', value: token.value };
    if (token.type === 'number') return { kind: 'number', value: Number(token.value) };
    if (token.type === 'symbol') return fail();
    if (take('(')) {
      const args: CheckExpression[] = [];
      if (!take(')')) {
        do {
          if (take('variadic', 'array', '[')) args.push(...list(']'));
          else args.push(or());
          // pg_get_expr may cast a VARIADIC array; the cast carries no meaning here.
          if (take('::')) typeName();
        } while (take(','));
        expect(')');
      }
      return { kind: 'call', name: token.value, args };
    }
    return { kind: 'name', name: token.value };
  }

  const expression = or();
  if (index !== tokens.length) fail();
  return expression;
}

const key = (expression: CheckExpression): string => JSON.stringify(expression);
const call = (name: string, ...args: CheckExpression[]): CheckExpression => ({ kind: 'call', name, args });
const number = (value: number): CheckExpression => ({ kind: 'number', value });
const isCall = <Name extends string>(expression: CheckExpression, name: Name): expression is Extract<CheckExpression, { kind: 'call' }> & { name: Name } =>
  expression.kind === 'call' && expression.name === name;

/** The value of a constant text, including SQLite's `'*[' || char(1) || ']*'` spelling. */
function constantText(expression: CheckExpression): string | null {
  if (expression.kind === 'text') return expression.value;
  if (isCall(expression, '||')) {
    const parts = expression.args.map(constantText);
    return parts.includes(null) ? null : parts.join('');
  }
  if (isCall(expression, 'char') && expression.args.every((arg) => arg.kind === 'number')) {
    return expression.args.map((arg) => String.fromCodePoint((arg as { value: number }).value)).join('');
  }
  return null;
}

/** The characters of a bracket set such as `0-9a-f`, sorted; null for one this reader does not know. */
function characterSet(body: string): string | null {
  if (body === '' || /[[\]\\^]/.test(body)) return null;
  const characters = new Set<string>();
  for (let index = 0; index < body.length; index += 1) {
    const first = body.charCodeAt(index);
    const isRange = body[index + 1] === '-' && index + 2 < body.length;
    const last = isRange ? body.charCodeAt(index + 2) : first;
    if (first < 32 || last > 126 || last < first) return null;
    for (let code = first; code <= last; code += 1) characters.add(String.fromCharCode(code));
    if (isRange) index += 2;
  }
  return [...characters].sort().join('');
}

type Piece = { set: string; min: number; max: number | null };

/** A whole-string regex made of literal characters and bracket sets, such as `^[a-z][a-z0-9]{0,31}$`. */
function regexPieces(pattern: string): Piece[] | null {
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) return null;
  const pieces: Piece[] = [];
  let rest = pattern.slice(1, -1);
  while (rest) {
    const item = rest.match(/^(?:\[([^\]]+)\]|\\([.+])|([A-Za-z0-9 :_-]))(?:\{(\d+)(?:,(\d+))?\}|([*+]))?/);
    if (!item) return null;
    const set = characterSet(item[1] ?? item[2] ?? item[3]);
    if (!set) return null;
    const min = item[6] ? Number(item[6] === '+') : Number(item[4] ?? 1);
    pieces.push({ set, min, max: item[6] ? null : Number(item[5] ?? item[4] ?? 1) });
    rest = rest.slice(item[0].length);
  }
  return pieces;
}

const union = (...sets: string[]) => [...new Set(sets.join(''))].sort().join('');
const onlyCharacters = (value: CheckExpression, set: string) => call('only characters', value, { kind: 'text', value: set });
const characterAt = (value: CheckExpression, position: number, set: string) =>
  call('character at', value, number(position), { kind: 'text', value: set });
const atLeast = (left: CheckExpression, right: CheckExpression): CheckExpression =>
  ({ kind: 'compare', operator: '>=', left, right });

/** The facts a regex states, in the vocabulary the SQLite spelling of the same rule reduces to. */
function regexFacts(value: CheckExpression, pattern: string): CheckExpression[] | null {
  const pieces = regexPieces(pattern);
  if (!pieces) return null;
  const min = pieces.reduce((total, piece) => total + piece.min, 0);
  const max = pieces.reduce<number | null>((total, piece) => (total === null || piece.max === null ? null : total + piece.max), 0);
  const every = union(...pieces.map((piece) => piece.set));
  const facts = [atLeast(call('octet_length', value), number(min))];
  if (max !== null) facts.push(atLeast(number(max), call('octet_length', value)));
  // Only the last piece may vary in width: after one that does, positions are no longer fixed.
  if (pieces.slice(0, -1).some((piece) => piece.min !== piece.max)) return null;
  let position = 1;
  const positions: CheckExpression[] = [];
  for (const piece of pieces) {
    if (piece.min !== piece.max) {
      if (piece.set === every) return [...facts, ...positions, onlyCharacters(value, every)];
      return [...facts, ...positions, onlyCharacters(call('substr', value, number(position)), piece.set)];
    }
    if (piece.set !== every) {
      for (let offset = 0; offset < piece.min; offset += 1) positions.push(characterAt(value, position + offset, piece.set));
    }
    position += piece.min;
  }
  return [...facts, ...positions, onlyCharacters(value, every)];
}

/**
 * A text pattern whose only wildcard is "any run of characters": `*` in SQLite's GLOB, `%` in Postgres's LIKE.
 * Both compare case-sensitively. SQLite's LIKE does not, so it is never treated as the same thing.
 */
function textPattern(value: CheckExpression, pattern: string, wildcard: '*' | '%'): CheckExpression | null {
  if ((wildcard === '*' ? /[?[\]%]/ : /[_\\*]/).test(pattern)) return null;
  const common = pattern.replaceAll(wildcard, '*');
  const prefix = common.match(/^([^*]+)\*$/)?.[1];
  return prefix
    ? { kind: 'compare', operator: '=', left: call('substr', value, number(1), number(prefix.length)), right: { kind: 'text', value: prefix } }
    : call('text pattern', value, { kind: 'text', value: common });
}

/**
 * Rules the two backends can only spell in different ways: SQLite has no regular expressions and Postgres has no
 * date() that returns null for a bad date. `value` stands for the checked column. `sqlite` and `postgres`
 * are what makes the rule hold on each side; the `alsoOn…` lists are checks written next to it that it already
 * implies. The parity test feeds the samples to both spellings, so an entry is tested and not only claimed.
 */
export interface EquivalentRule {
  name: string;
  sqlite: string[];
  alsoOnSqlite: string[];
  postgres: string[];
  alsoOnPostgres?: string[];
  accepts: Array<string | null>;
  rejects: string[];
}

const digitsBetween = (start: number, low: string, high: string) => [
  `substr(value, ${start}, 2) >= '${low}'`, `substr(value, ${start}, 2) <= '${high}'`,
];
const DATE_SHAPE = [
  `substr(value, 5, 1) = '-'`, `substr(value, 8, 1) = '-'`, `substr(value, 1, 4) <= '9999'`,
];
const BAD_DATES = ['', '2026-1-01', '2026-13-01', '2026-00-10', '2026-02-29', '2026-04-31', '0000-01-01', '2026/01/01', 'now', '2026-01-0a'];

export const EQUIVALENT_RULES: EquivalentRule[] = [
  {
    name: 'calendar date',
    sqlite: [`length(CAST(value AS BLOB)) = 10`, `substr(value, 1, 4) >= '0001'`, `(date(value, '+0 days') = value) IS TRUE`],
    alsoOnSqlite: [
      ...DATE_SHAPE, ...digitsBetween(6, '01', '12'), ...digitsBetween(9, '01', '31'),
      `substr(value, 6, 2) NOT IN ('04','06','09','11') OR substr(value, 9, 2) <= '30'`,
      `substr(value, 6, 2) <> '02' OR substr(value, 9, 2) <= '29'`,
    ],
    postgres: ['newcomer_valid_date(value)'],
    accepts: ['2026-01-01', '2024-02-29', '0001-01-01', '9999-12-31'],
    rejects: [...BAD_DATES, '2026-01-01 ', '10000-01-01'],
  },
  {
    name: 'calendar timestamp',
    sqlite: [`length(CAST(value AS BLOB)) = 19`, `substr(value, 1, 4) >= '0001'`, `(datetime(value, '+0 seconds') = value) IS TRUE`],
    alsoOnSqlite: [
      ...DATE_SHAPE, `substr(value, 11, 1) = ' '`, `substr(value, 14, 1) = ':'`, `substr(value, 17, 1) = ':'`,
      ...digitsBetween(12, '00', '23'), ...digitsBetween(15, '00', '59'), ...digitsBetween(18, '00', '59'),
      `(date(substr(value, 1, 10), '+0 days') = substr(value, 1, 10)) IS TRUE`,
    ],
    postgres: ['newcomer_valid_timestamp(value)'],
    accepts: ['2026-01-01 00:00:00', '2024-02-29 23:59:59', '0001-01-01 00:00:00', '9999-12-31 23:59:59'],
    rejects: [
      ...BAD_DATES.map((date) => `${date} 00:00:00`), '2026-01-01', '2026-01-01T00:00:00', '2026-01-01 24:00:00',
      '2026-01-01 00:60:00', '2026-01-01 00:00:60', '2026-01-01 00:00:00.0',
    ],
  },
  {
    name: 'UTC instant with milliseconds',
    // The null test matters: a CHECK passes when it is null, which is what strftime returns for a bad date.
    sqlite: [
      `strftime('%Y-%m-%dT%H:%M:%fZ', julianday(value)) = value`,
      `strftime('%Y-%m-%dT%H:%M:%fZ', julianday(value)) IS NOT NULL`,
    ],
    alsoOnSqlite: ['length(value) = 24'],
    postgres: [
      `to_char(value::timestamp with time zone AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') = value`,
      // Keeps years past 9999 out, which SQLite's date functions do not read.
      'octet_length(value) = 24',
    ],
    alsoOnPostgres: [`value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$'`],
    accepts: ['2026-01-01T00:00:00.000Z', '2026-12-31T23:59:59.999Z', '2024-02-29T12:34:56.789Z'],
    rejects: ['', 'not a date', '10000-01-01T00:00:00.000Z', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00Z', '2026-01-01 00:00:00.000', '2026-01-01T00:00:00.000+01:00', '2026-01-01T00:00:00.0000Z'],
  },
];

const EMAIL_LOCAL = `substr(value, 1, instr(value, '@') - 1)`;
const EMAIL_DOMAIN = `substr(value, instr(value, '@') + 1)`;
EQUIVALENT_RULES.push({
  name: 'newcomer email',
  sqlite: [`value IS NULL OR (
    value = lower(trim(value)) AND length(CAST(value AS BLOB)) BETWEEN 3 AND 254
    AND instr(value, '@') BETWEEN 2 AND length(value) - 1 AND instr(${EMAIL_DOMAIN}, '@') = 0
    AND ${EMAIL_LOCAL} NOT GLOB '*[^a-z0-9.!#$%&''*+/=?^_\`{|}~-]*'
    AND ${EMAIL_LOCAL} NOT GLOB '.*' AND ${EMAIL_LOCAL} NOT GLOB '*.' AND ${EMAIL_LOCAL} NOT GLOB '*..*'
    AND ${EMAIL_DOMAIN} NOT GLOB '*[^a-z0-9.-]*' AND ${EMAIL_DOMAIN} GLOB '*.*'
    AND ${EMAIL_DOMAIN} NOT GLOB '.*' AND ${EMAIL_DOMAIN} NOT GLOB '*.' AND ${EMAIL_DOMAIN} NOT GLOB '-*'
    AND ${EMAIL_DOMAIN} NOT GLOB '*-' AND ${EMAIL_DOMAIN} NOT GLOB '*..*' AND ${EMAIL_DOMAIN} NOT GLOB '*.-*'
    AND ${EMAIL_DOMAIN} NOT GLOB '*-.*'
  )`],
  alsoOnSqlite: [],
  postgres: ['newcomer_valid_email(value)'],
  accepts: [null, 'a@b.c', 'first.last+tag@mail.example.test', "o'neil`{|}~!#$%&*/=?^_-@example.test", '1@2.3'],
  rejects: [
    '', 'a@b', '@example.test', 'a@', 'A@example.test', ' a@example.test', 'a@example.test ', 'a@@example.test',
    '.a@example.test', 'a.@example.test', 'a..b@example.test', 'a@.example.test', 'a@example.test.', 'a@-example.test',
    'a@example-.test', 'a@example.-test', 'a@example.test-', 'a@example..test', 'a b@example.test', 'é@example.test',
    `${'a'.repeat(250)}@b.cd`,
  ],
});

/** The body of the Postgres function newcomer_valid_uuid, so that it compares with the SQLite spelling. */
const UUID_FUNCTION_BODY = "octet_length(value) = 36 AND value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";

const CONTROL = `${String.fromCharCode(1)}-${String.fromCharCode(31)}${String.fromCharCode(127)}`;

function canonicalCall(name: string, args: CheckExpression[]): CheckExpression {
  if (['length', 'octet_length'].includes(name) && args[0].kind === 'cast' && args[0].type === 'blob') {
    return call('octet_length', args[0].value);
  }
  // Postgres spells these three differently.
  if (name === 'left') return call('substr', args[0], number(1), args[1]);
  if (name === 'right' && args[1].kind === 'number') return call('substr', args[0], number(-args[1].value));
  if (name === 'newcomer_valid_uuid') return canonicalCheck(parseCheck(UUID_FUNCTION_BODY), args[0]);
  if (name === 'json_type' && args.length === 1) return call('json type', args[0]);
  if (name === 'jsonb_typeof' && args[0].kind === 'cast' && args[0].type === 'jsonb') return call('json type', args[0].value);
  if (name === 'postgres_like' && args[1].kind === 'text') {
    return textPattern(args[0], args[1].value, '%') ?? call(name, ...args);
  }
  if (name === 'glob' || name === 'regex') {
    const pattern = constantText(args[1]);
    const set = name === 'glob' && pattern ? characterSet(pattern.match(/^\[([\s\S]+)\]$/)?.[1] ?? '') : null;
    const one = set && oneCharacter(args[0], [...set].map((value) => ({ kind: 'text', value })));
    if (one) return one;
    const run = name === 'glob' && pattern !== null && pattern.length > 1 && !/^\*|^[^*]*$/.test(pattern)
      ? textPattern(args[0], pattern, '*') : null;
    if (run) return run;
    if (pattern !== null) return call(name, args[0], { kind: 'text', value: pattern });
  }
  return call(name, ...args);
}

const isNumber = (item: CheckExpression | undefined, value?: number) =>
  item?.kind === 'number' && (value === undefined || item.value === value);

/** `substr(x, 5, 1)` limited to some characters, however it is written. */
function oneCharacter(expression: CheckExpression, options: CheckExpression[]): CheckExpression | null {
  if (!isCall(expression, 'substr') || !isNumber(expression.args[2], 1)) return null;
  const position = expression.args[1];
  if (position.kind !== 'number' || position.value < 1) return null;
  const characters = options.map((option) => (option.kind === 'text' && option.value.length === 1 ? option.value : null));
  return characters.includes(null) ? null : characterAt(expression.args[0], position.value, union(...characters as string[]));
}

/** Facts SQLite has to check and Postgres guarantees through its column types. */
function guaranteedByPostgres(fact: CheckExpression): boolean {
  if (fact.kind !== 'compare' || fact.operator !== '=') return false;
  // Postgres text cannot contain a NUL character.
  if (isCall(fact.left, 'instr') && isNumber(fact.right, 0) && constantText(fact.left.args[1]) === '\0') return true;
  // A Postgres column only holds its own type. The column comparison already proves that the types match.
  return isCall(fact.left, 'typeof') && fact.right.kind === 'text' && ['integer', 'text'].includes(fact.right.value);
}

function negate(item: CheckExpression): CheckExpression {
  if (item.kind === 'not') return item.item;
  if (isCall(item, 'glob') || isCall(item, 'regex')) {
    const [value, pattern] = item.args;
    const text = pattern.kind === 'text' ? pattern.value : '';
    const body = item.name === 'glob' ? text.match(/^\*\[([\s\S]+)\]\*$/)?.[1] : text.match(/^\[([\s\S]+)\]$/)?.[1];
    // Not the same: on a UTF-8 server Postgres also counts U+0080 to U+009F as control characters.
    if (body === CONTROL) return call('no ASCII control characters', value);
    if (body === '[:cntrl:]') return call('no Unicode control characters', value);
    const set = body?.startsWith('^') ? characterSet(body.slice(1)) : null;
    if (set) return onlyCharacters(value, set);
  }
  return not(item);
}

/** True for a fact the other facts about the same value already imply. */
function implied(fact: CheckExpression, facts: CheckExpression[]): boolean {
  // Text with a JSON type is valid JSON.
  if (isCall(fact, 'json_valid')) {
    return facts.some((other) => other.kind === 'compare' && isCall(other.left, 'json type') && key(other.left.args[0]) === key(fact.args[0]));
  }
  const restricted = (value: CheckExpression) => facts
    .find((other) => isCall(other, 'only characters') && key(other.args[0]) === key(value));
  // `x = lower(trim(x))` says nothing when x cannot hold an upper-case letter or a space.
  if (fact.kind === 'compare' && fact.operator === '=') {
    for (const [lowered, value] of [[fact.left, fact.right], [fact.right, fact.left]]) {
      const lower = isCall(lowered, 'lower');
      const trimmed = lower ? lowered.args[0] : lowered;
      const trim = isCall(trimmed, 'trim') && trimmed.args.length === 1;
      if ((!lower && !trim) || key(trim ? trimmed.args[0] : trimmed) !== key(value)) continue;
      const only = restricted(value);
      if (!only || !isCall(only, 'only characters')) return false;
      const set = (only.args[1] as { value: string }).value;
      return !(lower && /[A-Z]/.test(set)) && !(trim && set.includes(' '));
    }
  }
  // `x LIKE 'https://%/path'` already starts with https://.
  if (fact.kind === 'compare' && isCall(fact.left, 'substr') && fact.right.kind === 'text' && isNumber(fact.left.args[1], 1)) {
    const { args } = fact.left;
    const prefix = fact.right.value;
    return isNumber(args[2], prefix.length) && facts.some((other) => isCall(other, 'text pattern')
      && key(other.args[0]) === key(args[0]) && (other.args[1] as { value: string }).value.split('*')[0].startsWith(prefix));
  }
  return false;
}

function combine(kind: 'and' | 'or', items: CheckExpression[]): CheckExpression {
  let flat = items.flatMap((item) => (item.kind === kind ? item.items : [item]));
  if (kind === 'and') {
    // A value limited to ASCII characters has as many characters as bytes, and length() of a BLOB counts bytes.
    const blobs = flat.filter(isBlob);
    const bytes = new Set(flat.flatMap((item) => {
      if (isCall(item, 'only characters')) return [key(item.args[0])];
      return isBlob(item) ? [key(item.left.args[0])] : [];
    }));
    flat = flat.filter((item) => !blobs.includes(item as never)).map((item) => mapLength(item, bytes)).map(tidyCompare);
    flat = shortenTails(mergeCharacters(tightest(flat)));
    flat = flat.filter((item) => !implied(item, flat) && !guaranteedByPostgres(item));
    flat = foldEquivalentRules(flat);
    if (flat.length === 0) throw new Error('a CHECK reduced to nothing');
  }
  const unique = [...new Map(flat.map((item) => [key(item), item])).entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  return unique.length === 1 ? unique[0][1] : { kind, items: unique.map(([, item]) => item) };
}

/** `typeof(x) = 'blob'`: a Postgres bytea column holds nothing else. */
function isBlob(fact: CheckExpression): fact is { kind: 'compare'; operator: string; left: Extract<CheckExpression, { kind: 'call' }>; right: CheckExpression } {
  return fact.kind === 'compare' && fact.operator === '=' && isCall(fact.left, 'typeof')
    && fact.right.kind === 'text' && fact.right.value === 'blob';
}

function namesIn(expression: CheckExpression): string[] {
  if (expression.kind === 'name') return [expression.name];
  return Object.values(expression).flat(2).flatMap((part) => (part !== null && typeof part === 'object' ? namesIn(part) : []));
}

// While the rules below are being read, they must not be folded into themselves.
let folding = true;
const foldedRules = new Map<string, Array<{ needed: string[]; spare: string[] }>>();

function factsOf(checks: string[], column: CheckExpression): string[] {
  if (checks.length === 0) return [];
  const rule = canonicalCheck({ kind: 'and', items: checks.map(parseCheck) }, column);
  return (rule.kind === 'and' ? rule.items : [rule]).map(key);
}

function spellingsOf(rule: EquivalentRule, name: string): Array<{ needed: string[]; spare: string[] }> {
  const id = `${rule.name}:${name}`;
  let spellings = foldedRules.get(id);
  if (!spellings) {
    const column: CheckExpression = { kind: 'name', name };
    folding = false;
    try {
      spellings = [
        { needed: factsOf(rule.sqlite, column), spare: rule.alsoOnSqlite.flatMap((check) => factsOf([check], column)) },
        { needed: factsOf(rule.postgres, column), spare: (rule.alsoOnPostgres ?? []).flatMap((check) => factsOf([check], column)) },
      ];
    } finally {
      folding = true;
    }
    foldedRules.set(id, spellings);
  }
  return spellings;
}

function foldEquivalentRules(facts: CheckExpression[]): CheckExpression[] {
  if (!folding) return facts;
  let result = facts;
  for (const name of new Set(facts.flatMap(namesIn))) {
    for (const rule of EQUIVALENT_RULES) {
      for (const { needed, spare } of spellingsOf(rule, name)) {
        const present = new Set(result.map(key));
        if (!needed.every((fact) => present.has(fact))) continue;
        result = result.filter((fact) => !needed.includes(key(fact)) && !spare.includes(key(fact)));
        result.push(call(rule.name, { kind: 'name', name }));
      }
    }
  }
  return result;
}

/** Moves the start of "only these characters from here on" past a position already checked. */
function shortenTails(facts: CheckExpression[]): CheckExpression[] {
  return facts.map((fact) => {
    if (!isCall(fact, 'only characters') || !isCall(fact.args[0], 'substr') || fact.args[0].args.length !== 2) return fact;
    const [value, start] = fact.args[0].args;
    const set = (fact.args[1] as { value: string }).value;
    if (start.kind !== 'number' || start.value < 1) return fact;
    let position = start.value;
    while (facts.some((other) => isCall(other, 'character at') && key(other.args[0]) === key(value) && isNumber(other.args[1], position)
      && [...(other.args[2] as { value: string }).value].every((character) => set.includes(character)))) position += 1;
    return onlyCharacters(call('substr', value, number(position)), set);
  });
}

/** Intersects everything said about which character may stand where in one value. */
function mergeCharacters(facts: CheckExpression[]): CheckExpression[] {
  let merged = facts;
  for (const only of facts) {
    if (!isCall(only, 'only characters')) continue;
    const [value, allowed] = only.args as [CheckExpression, { kind: 'text'; value: string }];
    const about = (fact: CheckExpression): fact is Extract<CheckExpression, { kind: 'call' }> =>
      isCall(fact, 'character at') && key(fact.args[0]) === key(value);
    const positions = new Map<number, string>();
    const restrict = (position: number, set: string) => {
      const current = positions.get(position) ?? allowed.value;
      positions.set(position, [...current].filter((character) => set.includes(character)).join(''));
    };
    for (const fact of facts) {
      if (about(fact)) restrict((fact.args[1] as { value: number }).value, (fact.args[2] as { value: string }).value);
    }
    // SQLite's UUID spelling: 36 characters, four of them '-', and 32 left once every '-' is removed, so no
    // other position holds one.
    const length = call('octet_length', value);
    const dashes = [...positions].filter(([, set]) => set === '-').length;
    const without = (fact: CheckExpression) => fact.kind === 'compare' && fact.operator === '='
      && key(fact.left) === key(call('length', call('replace', value, { kind: 'text', value: '-' }, { kind: 'text', value: '' })))
      && facts.some((other) => key(other) === key(atLeast(length, number((fact.right as { value: number }).value + dashes))))
      && facts.some((other) => key(other) === key(atLeast(number((fact.right as { value: number }).value + dashes), length)));
    const spread = merged.find(without);
    if (spread) {
      const total = ((spread as { right: CheckExpression }).right as { value: number }).value + dashes;
      for (let position = 1; position <= total; position += 1) {
        if (positions.get(position) !== '-') restrict(position, allowed.value.replace('-', ''));
      }
    }
    merged = merged.filter((fact) => !about(fact) && fact !== spread);
    for (const [position, set] of positions) if (set !== allowed.value) merged.push(characterAt(value, position, set));
  }
  return merged;
}

/** Of several constant bounds on one value, only the tightest says anything. */
function tightest(facts: CheckExpression[]): CheckExpression[] {
  const bounds = new Map<string, { index: number; value: number }>();
  const dropped = new Set<number>();
  const expanded = facts.flatMap((fact): CheckExpression[] => (
    // `octet_length(x) = 64` is both bounds at once, which is how a regex states it.
    fact.kind === 'compare' && fact.operator === '=' && fact.right.kind === 'number' && isCall(fact.left, 'octet_length')
      ? [atLeast(fact.left, fact.right), atLeast(fact.right, fact.left)]
      : [fact]
  ));
  expanded.forEach((fact, index) => {
    if (fact.kind !== 'compare' || fact.operator !== '>=') return;
    const lower = fact.right.kind === 'number';
    const limit = lower ? fact.right : fact.left;
    if (limit.kind !== 'number') return;
    const name = `${lower}:${key(lower ? fact.left : fact.right)}`;
    const current = bounds.get(name);
    if (current && (lower ? current.value >= limit.value : current.value <= limit.value)) { dropped.add(index); return; }
    if (current) dropped.add(current.index);
    bounds.set(name, { index, value: limit.value });
  });
  return expanded.filter((_, index) => !dropped.has(index));
}

function mapLength(fact: CheckExpression, ascii: Set<string>): CheckExpression {
  if (fact.kind !== 'compare') return fact;
  const side = (item: CheckExpression) =>
    isCall(item, 'length') && ascii.has(key(item.args[0])) ? call('octet_length', ...item.args) : item;
  return { ...fact, left: side(fact.left), right: side(fact.right) };
}

/** One direction for every comparison: `a <= b` is `b >= a`, and a constant stands right of `=`. */
function tidyCompare(expression: CheckExpression): CheckExpression {
  if (expression.kind !== 'compare') return expression;
  const { operator, left, right } = expression;
  if (operator === '<=' || operator === '<') return { kind: 'compare', operator: operator === '<' ? '>' : '>=', left: right, right: left };
  if (operator !== '=') return expression;
  const constant = (item: CheckExpression) => item.kind === 'text' || item.kind === 'number';
  const swap = constant(left) !== constant(right) ? constant(left) : key(left) > key(right);
  return swap ? { ...expression, left: right, right: left } : expression;
}

/** `column` replaces the name `value` in the rule texts of this file. */
export function canonicalCheck(expression: CheckExpression, column?: CheckExpression): CheckExpression {
  const inner = (part: CheckExpression) => canonicalCheck(part, column);
  switch (expression.kind) {
    case 'and':
    case 'or':
      return combine(expression.kind, expression.items.map(inner));
    case 'not':
      return negate(inner(expression.item));
    case 'compare': {
      const result = tidyCompare({ ...expression, left: inner(expression.left), right: inner(expression.right) });
      return (result.kind === 'compare' && result.operator === '=' && oneCharacter(result.left, [result.right])) || result;
    }
    case 'in': {
      const value = inner(expression.value);
      const options = [...new Map(expression.options.map(inner).map((option) => [key(option), option])).entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1)).map(([, option]) => option);
      const one = oneCharacter(value, options);
      if (one) return one;
      return options.length === 1
        ? tidyCompare({ kind: 'compare', operator: '=', left: value, right: options[0] })
        : { kind: 'in', value, options };
    }
    case 'is':
      return { ...expression, value: inner(expression.value) };
    case 'cast': {
      const value = inner(expression.value);
      // Postgres adds casts to text, and to a constant's number type; neither changes the value.
      if (expression.type === 'text') return value;
      const numeric = value.kind === 'number' || (value.kind === 'text' && /^-?\d+$/.test(value.value));
      if (numeric && ['integer', 'bigint', 'double precision'].includes(expression.type)) {
        return number(Number((value as { value: string | number }).value));
      }
      return { ...expression, value };
    }
    case 'call': {
      const result = canonicalCall(expression.name, expression.args.map(inner));
      const named = result.kind === 'call'
        && EQUIVALENT_RULES.find((rule) => rule.postgres[0] === `${result.name}(value)`);
      if (named) return call(named.name, ...result.args);
      if (isCall(result, 'regex') && result.args[1].kind === 'text') {
        const facts = regexFacts(result.args[0], result.args[1].value);
        if (facts) return combine('and', facts);
      }
      return result;
    }
    case 'case': {
      // SQLite must not read the JSON functions on invalid JSON, so it writes
      // CASE WHEN json_valid(x) THEN … ELSE 0 END for `json_valid(x) AND …`.
      const [[condition, result]] = expression.branches;
      if (expression.branches.length === 1 && expression.otherwise?.kind === 'number' && expression.otherwise.value === 0
        && isCall(condition, 'json_valid')) return inner({ kind: 'and', items: [condition, result] });
      return {
        kind: 'case',
        branches: expression.branches.map(([condition, result]) => [inner(condition), inner(result)]),
        otherwise: expression.otherwise && inner(expression.otherwise),
      };
    }
    case 'name':
      return column && expression.name === 'value' ? column : expression;
    default:
      return expression;
  }
}

/** `0123456789abcdef` as `0-9a-f`. */
function printSet(set: string): string {
  return set.replace(/[\s\S]+/, (characters) => {
    let text = '';
    for (let index = 0; index < characters.length;) {
      let end = index;
      while (characters.charCodeAt(end + 1) === characters.charCodeAt(end) + 1) end += 1;
      text += end - index >= 2 ? `${characters[index]}-${characters[end]}` : characters.slice(index, end + 1);
      index = end + 1;
    }
    return text;
  });
}

/** Rules as text, with everything said about single positions of one value gathered into one rule. */
function printRules(items: CheckExpression[]): string[] {
  const positions = new Map<string, Array<[number, string]>>();
  const texts: string[] = [];
  for (const item of items) {
    if (!isCall(item, 'character at')) { texts.push(printCheck(item)); continue; }
    const value = printCheck(item.args[0]);
    positions.set(value, [...positions.get(value) ?? [], [(item.args[1] as { value: number }).value, (item.args[2] as { value: string }).value]]);
  }
  for (const [value, entries] of positions) {
    entries.sort(([a], [b]) => a - b);
    const runs: Array<{ from: number; to: number; set: string }> = [];
    for (const [position, set] of entries) {
      const last = runs.at(-1);
      if (last && last.set === set && last.to === position - 1) last.to = position;
      else runs.push({ from: position, to: position, set });
    }
    texts.push(`characters of ${value}: ${runs.map(({ from, to, set }) => `${from === to ? from : `${from}-${to}`} [${printSet(set)}]`).join(', ')}`);
  }
  return texts.sort();
}

/** A short, readable text for a canonical expression; the texts are what the parity test compares. */
export function printCheck(expression: CheckExpression): string {
  const print = printCheck;
  const side = (part: CheckExpression) => (['compare', 'not', 'in', 'is'].includes(part.kind) ? `(${print(part)})` : print(part));
  switch (expression.kind) {
    case 'and':
    case 'or': return `(${printRules(expression.items).join(` ${expression.kind} `)})`;
    case 'not': return `not ${side(expression.item)}`;
    case 'compare': {
      const { left, operator, right } = expression;
      if (['number', 'text'].includes(left.kind) && operator.startsWith('>')) return `${side(right)} ${operator.replace('>', '<')} ${print(left)}`;
      return `${side(left)} ${operator} ${side(right)}`;
    }
    case 'in': return `${side(expression.value)} in (${expression.options.map(print).join(', ')})`;
    case 'is': return `${side(expression.value)} is ${expression.target}`;
    case 'cast': return `cast(${print(expression.value)} as ${expression.type})`;
    case 'call':
      if (expression.name === 'only characters') return `only characters(${print(expression.args[0])}, [${printSet((expression.args[1] as { value: string }).value)}])`;
      return `${expression.name}(${expression.args.map(print).join(', ')})`;
    case 'case': return `case ${expression.branches.map(([condition, result]) => `when ${print(condition)} then ${print(result)}`).join(' ')}`
      + `${expression.otherwise ? ` else ${print(expression.otherwise)}` : ''} end`;
    case 'text': return `'${expression.value.replaceAll("'", "''")}'`;
    case 'number': return String(expression.value);
    case 'name': return expression.name;
  }
}

/** True when a null `name` makes the whole expression null, never false. */
function nullWhenNull(expression: CheckExpression, name: string): boolean {
  if (expression.kind === 'and') return expression.items.every((item) => nullWhenNull(item, name));
  if (expression.kind === 'compare') return [expression.left, expression.right].some((side) => isPlain(side) && namesIn(side).includes(name));
  if (expression.kind === 'in') return isPlain(expression.value) && namesIn(expression.value).includes(name);
  return isCall(expression, 'only characters') && isPlain(expression.args[0]) && namesIn(expression.args[0]).includes(name);
}

/** A column, or a chain of functions that return null for a null argument. */
function isPlain(expression: CheckExpression): boolean {
  if (expression.kind === 'name') return true;
  return expression.kind === 'call' && ['length', 'octet_length', 'lower', 'trim', 'substr', 'instr'].includes(expression.name)
    && isPlain(expression.args[0]);
}

/** A CHECK passes when it is null, so `x IS NULL OR x > 0` as a whole CHECK says the same as `x > 0`. */
function withoutNullCase(rule: CheckExpression): CheckExpression {
  if (rule.kind !== 'or' || rule.items.length !== 2) return rule;
  const test = rule.items.find((item) => item.kind === 'is' && item.target === 'null' && item.value.kind === 'name');
  const rest = rule.items.find((item) => item !== test)!;
  return test?.kind === 'is' && test.value.kind === 'name' && nullWhenNull(rest, test.value.name) ? rest : rule;
}

/** The separate rules of a table: CHECK (a AND b) says the same as CHECK (a), CHECK (b). */
export function checkRules(checks: string[]): string[] {
  if (checks.length === 0) return [];
  const whole = canonicalCheck({ kind: 'and', items: checks.map(parseCheck) });
  const rules = (whole.kind === 'and' ? whole.items : [whole]).map(withoutNullCase);
  const again = combine('and', rules);
  return printRules(again.kind === 'and' ? again.items : [again]);
}
