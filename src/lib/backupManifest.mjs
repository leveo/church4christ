// Skip Cloudflare's own _cf_ tables, as its exporter does.
// These queries also run in the Worker. D1 limits a result to 100 columns.
export const d1Tables = "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name";
export function countQueries(names) {
  if (!names.length || names.some(name => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name))) throw new Error('Unexpected table list');
  const queries = [];
  for (let i = 0; i < names.length; i += 75) {
    queries.push('SELECT ' + names.slice(i, i + 75).map(name => `(SELECT count(*) FROM "${name}") AS "${name}"`).join(','));
  }
  return queries;
}

// Do not return text keys (they can be addresses or tokens). Use the SQLite
// rowid, or a one-based position in primary-key order for WITHOUT ROWID.
const columnsSql = `SELECT t.name, p.name AS col, p.pk, t.wr
  FROM pragma_table_list t, pragma_table_info(t.name) p
  WHERE t.schema='main' AND t.type='table' AND t.name NOT GLOB 'sqlite_*'
  AND t.name NOT GLOB '_cf_*' ORDER BY t.name,p.cid`;
const maxExamples = 10;

function inspection(name, columns) {
  const pk = columns.filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => `"${c.col}"`);
  const key = columns[0].wr ? `'#'||row_number() OVER (ORDER BY ${pk.join(',')})` : 'CAST(_rowid_ AS TEXT)';
  // Miniflare emits replace(...) over the entire string, embeds NUL in SQL
  // and passes integers through JS numbers. Never include a value in a flag.
  const flags = columns.map(({ col }) => {
    const c = `"${col}"`;
    return `CASE typeof(${c}) WHEN 'text' THEN CASE WHEN instr(${c},char(0)) OR
      (instr(${c},'\\n') AND instr(${c},char(10))) OR (instr(${c},'\\r') AND instr(${c},char(13))) THEN '${col},' ELSE '' END
      WHEN 'integer' THEN CASE WHEN ${c} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN '${col},' ELSE '' END ELSE '' END`;
  });
  // Keep the running count and a bounded sample, even if every row is affected.
  return `(SELECT json_array(count(*),count(nullif(flags,'')),
    group_concat(CASE WHEN flags<>'' AND hits<=${maxExamples} THEN k||':'||flags END,';'))
    FROM (SELECT k,flags,sum(flags<>'') OVER (ROWS UNBOUNDED PRECEDING) AS hits
    FROM (SELECT ${key} AS k,${flags.join('||')} AS flags FROM "${name}" LIMIT -1 OFFSET 0))) AS "${name}"`;
}

export async function inspectSource(read, limit = 88000) {
  const columns = await read(columnsSql);
  const tables = new Map();
  for (const c of columns) {
    if (![c.name,c.col].every(v => /^[A-Za-z_]\w*$/.test(v))) throw new Error('Unexpected schema');
    if (!tables.has(c.name)) tables.set(c.name, []);
    tables.get(c.name).push(c);
  }
  const queries = [];
  for (const [name, cols] of tables) {
    const sql = inspection(name, cols);
    if (!queries.length || queries.at(-1).length + sql.length > limit) queries.push('SELECT ' + sql);
    else queries[queries.length-1] += ',' + sql;
  }
  // 30 polls + kickoff + download + schema + history + bookmark. Leave
  // headroom under 50 external calls. Fall back before reading any rows.
  const counts = {};
  if ((limit === 88000 && queries.length > 12) || queries.some(q => q.length > limit)) {
    for (const sql of countQueries([...tables.keys()])) Object.assign(counts, (await read(sql))[0]);
    return { counts, review: null };
  }
  let affected = 0;
  const examples = [];
  for (const sql of queries) {
    for (const [table, result] of Object.entries((await read(sql))[0])) {
      const [n, hits, sample] = JSON.parse(result);
      counts[table] = n;
      affected += hits;
      if (sample && affected <= maxExamples) {
        for (const item of sample.split(';')) examples.push(table + ':' + item.slice(0,-1));
      }
    }
  }
  if (!tables.size || ![...tables.keys()].every(name => Number.isSafeInteger(counts[name])) ||
      !Number.isSafeInteger(affected)) throw new Error('Missing counts');
  return { counts, review: { affected, examples: affected > maxExamples ? [] : examples } };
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
  const { counts, review } = await inspectSource(query);
  const latestMigration = (await query('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1'))[0].name;
  const current = await request('/time_travel/bookmark', {});
  // R2 supplies MD5 for single PUT and a composite checksum for multipart.
  // No buffering, second download or per-byte work in the scheduled Worker.
  const md5 = object.checksums?.md5;
  const checksum = md5
    ? { algorithm: 'md5', value: Array.from(new Uint8Array(md5), n => n.toString(16).padStart(2, '0')).join('') }
    : { algorithm: 'r2-multipart', value: object.etag, partBytes };
  if (!md5 && !/^[0-9a-f]{32}-[1-9]\d*$/.test(object.etag)) throw new Error('Checksum unavailable');
  const manifest = { format: 1, backend: 'd1', appVersion: version, latestMigration, counts, checksum, review,
    snapshot: bookmark && current.bookmark === bookmark ? 'matched' : 'unconfirmed' };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(manifest)));
  return { ...manifest, metadataHash: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') };
}
