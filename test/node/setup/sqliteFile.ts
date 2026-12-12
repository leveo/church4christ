// A SQLite database file for the upgrade-history tests, through the SQLite that ships
// with Node. Nothing has to be installed, so the tests run the same on every platform.
import { DatabaseSync } from 'node:sqlite';

function open(database: string): DatabaseSync {
  // Foreign keys are enforced, as D1 enforces them.
  return new DatabaseSync(database, { enableForeignKeyConstraints: true });
}

/** Runs a script of any number of statements, as a migration is applied. */
export function runSql(database: string, script: string): void {
  const db = open(database);
  try {
    db.exec(script);
  } finally {
    db.close();
  }
}

/** Runs each SELECT and returns one line per row, columns joined with `|` and NULL as an empty string. */
export function selectLines(database: string, ...selects: string[]): string {
  const db = open(database);
  try {
    const lines: string[] = [];
    for (const select of selects) {
      const statement = db.prepare(select);
      statement.setReturnArrays(true);
      for (const row of statement.all() as unknown as unknown[][]) {
        lines.push(row.map((value) => (value === null ? '' : String(value))).join('|'));
      }
    }
    return lines.join('\n');
  } finally {
    db.close();
  }
}
