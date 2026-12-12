/**
 * Every statement on the local D1 adapter starts its own Wrangler process, and one
 * process can answer many. These helpers let a step share a process in local mode.
 * Deploy mode and Postgres get their statements back untouched, so they keep sending
 * the same commands in the same order.
 */
const sharesProcess = (db) => db?.mode === 'local' && typeof db.batch === 'function';

/**
 * Returns one reader per statement, in order, with the statement's own `all` and `first`.
 * In local mode the first use runs all of them in one process. If that fails, every reader
 * fails with it, unless `isolateFailures` asks for each statement to then run on its own,
 * so that a broken table is reported by the check that needs it and by no other.
 * @param {any} db @param {any[]} statements @param {{ isolateFailures?: boolean }} [options]
 */
export function groupReads(db, statements, { isolateFailures = false } = {}) {
  if (!sharesProcess(db)) return statements;
  let shared;
  const read = async (index) => {
    shared ??= db.batch(statements).catch((error) => { if (isolateFailures) return null; throw error; });
    const results = await shared;
    return results ? results[index] : statements[index].all();
  };
  return statements.map((_statement, index) => ({
    all: () => read(index),
    async first(column) {
      const row = (await read(index)).results[0] ?? null;
      return row !== null && column !== undefined ? row[column] ?? null : row;
    },
  }));
}

/**
 * Collects writes for one transaction in local mode; `flush` runs them in the order they
 * were added. Elsewhere each write runs when it is added and `flush` does nothing.
 * @param {any} db
 */
export function groupWrites(db) {
  const pending = [];
  return {
    async add(statement) {
      if (sharesProcess(db)) pending.push(statement);
      else await statement.run();
    },
    async flush() { if (pending.length) await db.batch(pending.splice(0)); },
  };
}
