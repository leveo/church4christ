// An in-memory SQLite database for the upgrade-history tests, through the SQLite that
// ships with Node. Nothing has to be installed and nothing touches the disk, so the
// tests run the same on every platform and do not slow down on a busy machine.
import { DatabaseSync } from 'node:sqlite';

export interface UpgradeDatabase {
  /** Runs a script of any number of statements, as a migration is applied. */
  run(script: string): void;
  /** Runs each SELECT and returns one line per row, columns joined with `|` and NULL as an empty string. */
  lines(...selects: string[]): string;
  close(): void;
}

export function openUpgradeDatabase(): UpgradeDatabase {
  // Foreign keys are enforced, as D1 enforces them.
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  return {
    run: (script) => db.exec(script),
    lines: (...selects) => selects.flatMap((select) => {
      const statement = db.prepare(select);
      statement.setReturnArrays(true);
      return (statement.all() as unknown as unknown[][])
        .map((row) => row.map((value) => (value === null ? '' : String(value))).join('|'));
    }).join('\n'),
    close: () => db.close(),
  };
}
