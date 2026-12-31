// A row stored under a Learning connection belongs to that connection's campus. The request database
// adds the campus only while one campus is chosen: in all-campuses mode, in scheduled jobs and in
// provider webhooks nothing does, and the column default would file the row under the first campus.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The two records that start in the campus of the request; everything else hangs off a connection. */
const CHOSEN_BY_REQUEST = ['learning_provider_connections', 'learning_programs'];

describe('Learning inserts', () => {
  it('name the campus wherever a row belongs to a connection', () => {
    const inserts = readdirSync('src/lib').filter((file) => /^learning.*\.ts$/u.test(file)).flatMap((file) => (
      [...readFileSync(`src/lib/${file}`, 'utf8').matchAll(/INSERT(?: OR \w+)? INTO (learning_\w+)\s*\(([^)]*)\)/gu)]
        .map(([, table, columns]) => ({ file, table, columns: columns.split(',').map((column) => column.trim()) }))
    ));
    expect(inserts.length).toBeGreaterThan(20);
    expect(inserts.filter(({ table, columns }) => (
      !CHOSEN_BY_REQUEST.includes(table) && !columns.includes('campus_id')
    )).map(({ file, table }) => `${file}: ${table}`)).toEqual([]);
  });
});
