// Chunked `IN (…)` reads. D1 rejects a statement with more than 100 bound
// parameters, so a list that can grow with the church (called people, team
// members, teams) cannot be bound in one query there. Postgres has no such
// limit but runs the same code.

/** Ids bound per query; leaves ten of D1's 100 parameters for the rest of the statement. */
export const IN_CHUNK_SIZE = 90;

/**
 * Run an `IN (…)` query over any number of ids and return all of its rows.
 * `query` receives the placeholder list and the ids to bind for one chunk. Up to
 * IN_CHUNK_SIZE ids it runs exactly once and its rows are returned untouched, in
 * the database's order. Above that the ids are de-duplicated, the chunks run in
 * parallel and their rows are joined in id-list order, or sorted by `compare`.
 * A query with an ORDER BY must pass `compare`.
 *
 * Only for a positive IN that filters rows: NOT IN, LIMIT, and aggregates that
 * span chunks (COUNT DISTINCT, say) give wrong answers when split.
 */
export async function queryInChunks<T, Id extends number | string = number>(
  ids: readonly Id[],
  query: (marks: string, chunk: readonly Id[]) => Promise<{ results: T[] }>,
  compare?: (a: T, b: T) => number,
): Promise<T[]> {
  if (ids.length === 0) return [];
  const marksFor = (n: number) => Array.from({ length: n }, () => '?').join(', ');
  if (ids.length <= IN_CHUNK_SIZE) return (await query(marksFor(ids.length), ids)).results;
  const unique = [...new Set(ids)];
  const chunks: Id[][] = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK_SIZE) chunks.push(unique.slice(i, i + IN_CHUNK_SIZE));
  const rows = (await Promise.all(chunks.map((chunk) => query(marksFor(chunk.length), chunk)))).flatMap((r) => r.results);
  return compare ? rows.sort(compare) : rows;
}

/**
 * Ids written into the SQL text, for a list that must stay in one statement: a
 * `NOT IN (…)` cannot be split into chunks, and Postgres and SQLite share no function
 * that unpacks one bound list. Only for integer keys; anything else throws.
 */
export function integerList(ids: readonly number[]): string {
  if (!ids.every((id) => Number.isSafeInteger(id))) throw new Error('integer_list_invalid');
  return ids.join(', ');
}

/**
 * Compare text by Unicode code point: the order SQLite's default BINARY collation
 * gives UTF-8 text. (`<` compares UTF-16 units, which misplaces rarer Han
 * characters outside the basic plane.)
 */
export function compareText(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] !== y[i]) return x[i].codePointAt(0)! - y[i].codePointAt(0)!;
  }
  return x.length - y.length;
}
