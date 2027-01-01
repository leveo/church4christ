// Counts the D1 statements one request to the built worker runs. SELF.fetch runs the
// worker in this isolate, so wrapping the D1 prototypes here sees every statement it
// sends, whichever module prepared it. Each statement in a batch is counted on its own.
import { env } from 'cloudflare:test';
import { get } from './helpers';

interface Query { sql: string; args: unknown[] }
type Method = (this: object, ...args: unknown[]) => unknown;

const log: Query[] = [];
const queries = new WeakMap<object, Query>();
let installed = false;

function install(): void {
  if (installed) return;
  installed = true;
  const database = Object.getPrototypeOf(env.DB) as Record<string, Method>;
  const statement = Object.getPrototypeOf(env.DB.prepare('SELECT 1')) as Record<string, Method>;

  const { prepare, batch } = database;
  database.prepare = function (sql) {
    const prepared = prepare.call(this, sql) as object;
    queries.set(prepared, { sql: String(sql).replace(/\s+/gu, ' ').trim(), args: [] });
    return prepared;
  };
  database.batch = function (statements) {
    for (const item of statements as object[]) log.push(queries.get(item)!);
    return batch.call(this, statements);
  };
  const { bind } = statement;
  statement.bind = function (...args) {
    const bound = bind.apply(this, args) as object;
    queries.set(bound, { sql: queries.get(this)!.sql, args });
    return bound;
  };
  for (const name of ['first', 'all', 'run', 'raw']) {
    const original = statement[name];
    statement[name] = function (...args) {
      log.push(queries.get(this)!);
      return original.apply(this, args);
    };
  }
}

/** How many statements `run` sends. Unlike `measure`, it runs once, so it also fits a change. */
export async function countQueries(run: () => Promise<void>): Promise<number> {
  install();
  log.length = 0;
  await run();
  return log.length;
}

export interface MeasuredRequest {
  status: number;
  headers: Headers;
  body: string;
  /** One line per statement, in order: the SQL with its bound values. */
  queries: string[];
  /** Statements that ran more than once with the same bound values. */
  duplicates: string[];
}

/**
 * One request and the statements it ran. The language, theme and module settings are
 * memoized per isolate for a minute, so a first identical request warms them: the result
 * is what every request pays, not what one request a minute pays.
 */
export async function measure(path: string, headers: Record<string, string> = {}): Promise<MeasuredRequest> {
  install();
  await (await get(path, headers)).arrayBuffer();
  log.length = 0;
  const response = await get(path, headers);
  // Components query while the body streams, so read it to the end before counting.
  const body = await response.text();
  const ran = log.map(({ sql, args }) => `${sql} ${JSON.stringify(args)}`);
  return {
    status: response.status,
    headers: response.headers,
    body,
    queries: ran,
    duplicates: [...new Set(ran.filter((query, index) => ran.indexOf(query) !== index))],
  };
}
