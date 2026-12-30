// These queries also run in the Worker. D1 limits a result to 100 columns.
export const d1Tables = "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name <> '_cf_KV' ORDER BY name";
export function countQueries(names) {
  if (!names.length || names.some(name => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name))) throw new Error('Unexpected table list');
  const queries = [];
  for (let i = 0; i < names.length; i += 75) {
    queries.push('SELECT ' + names.slice(i, i + 75).map(name => `(SELECT count(*) FROM "${name}") AS "${name}"`).join(','));
  }
  return queries;
}

// Read the same database ID that supplied the export, independently of the SQL.
// A later bookmark means these counts may include writes after the snapshot.
export async function nightlyManifest({ base, headers, fetcher, bookmark, object, version, partBytes }) {
  const signal = AbortSignal.timeout(15_000);
  async function request(path, options) {
    const response = await fetcher(base + path, { headers, signal, ...options });
    if (!response.ok) throw new Error('Backup inventory unavailable');
    return (await response.json()).result;
  }
  async function query(sql) {
    const result = await request('/query', { method: 'POST', body: JSON.stringify({ sql }) });
    return result[0].results;
  }
  const names = (await query(d1Tables)).map(row => row.name);
  const counts = {};
  for (const sql of countQueries(names)) Object.assign(counts, (await query(sql))[0]);
  if (!names.every(name => Number.isSafeInteger(counts[name]))) throw new Error('Missing counts');
  const latestMigration = (await query('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1'))[0].name;
  const current = await request('/time_travel/bookmark', {});
  // R2 supplies MD5 for single PUT and a composite checksum for multipart.
  // No buffering, second download or per-byte work in the scheduled Worker.
  const md5 = object.checksums?.md5;
  const checksum = md5
    ? { algorithm: 'md5', value: Array.from(new Uint8Array(md5), n => n.toString(16).padStart(2, '0')).join('') }
    : { algorithm: 'r2-multipart', value: object.etag, partBytes };
  if (!md5 && !/^[0-9a-f]{32}-[1-9]\d*$/.test(object.etag)) throw new Error('Checksum unavailable');
  return { format: 1, backend: 'd1', appVersion: version, latestMigration, counts, checksum,
    snapshot: bookmark && current.bookmark === bookmark ? 'matched' : 'unconfirmed' };
}
