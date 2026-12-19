#!/usr/bin/env node
// Convert saved Planning Center MCP responses into People import files.
// Guide: docs/planning-center-mcp.md. This command is offline: it never calls Planning Center.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadImportContract } from './contract.mjs';
import { NO_CAMPUS, convertExport, membershipMap } from './convert.mjs';
import { ConversionError, readExport } from './pages.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BASE = '.church/imports/planning-center';
const SKIPPED = 'skipped-records.csv';
const REPORT = 'report.json';
const GENERATED = /^(?:people-\d{3,}\.csv|skipped-records\.csv|report\.json)$/;

export const HELP = `Usage: npm run planning-center:convert -- [options]

Turn saved Planning Center MCP responses into CSV files for Admin -> People -> Import.
Reads local files only. See docs/planning-center-mcp.md.

  --input DIR            Saved people_search and people_households responses, one JSON file
                         per page (default ${BASE}/raw)
  --output DIR           Where to write the files (default ${BASE}/csv)
  --membership-map FILE  JSON object: your Planning Center membership value -> visitor,
                         regular, member, or inactive
  --existing PATH        People export CSV, or the unzipped export directory, from
                         Church4Christ; people already there are left out. Can be repeated
  --campus ID            Write only the people of this Planning Center primary campus, or
                         "none" for people without one. Can be repeated
  --max-rows NUMBER      Rows per file, 1 to 200 (default 200)
  --as-of YYYY-MM-DD     Export date for age and birthday checks (default: the newest
                         date in the saved responses)
  --help                 Show this help
`;

const fail = (message) => { throw new ConversionError(message); };

/** Resolve links in the part of the path that exists, so a link cannot hide the real target. */
function realTarget(path) {
  const missing = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return { existing: realpathSync.native(current), target: join(realpathSync.native(current), ...missing) };
}

function insideGitCheckout(directory) {
  for (let current = directory; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return true;
    if (dirname(current) === current) return false;
  }
}

/** Personal data may live outside Git or under an ignored path, never where it can be committed. */
export function assertPrivateDirectory(path, label) {
  const { existing, target } = realTarget(path);
  if (!statSync(existing).isDirectory()) fail(`The ${label} path is not a directory.`);
  if (!insideGitCheckout(existing)) return target;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const git = (...args) => spawnSync('git', ['-C', existing, ...args], { env, encoding: 'utf8', windowsHide: true });
  const ignored = git('check-ignore', '-q', '--', join(target, 'people-001.csv'));
  const tracked = git('ls-files', '--', target);
  if (ignored.status !== 0 || tracked.status !== 0 || tracked.stdout !== '') {
    fail(`The ${label} directory could be committed to Git. Use a directory under ${BASE}/, which Git ignores.`);
  }
  return target;
}

function isInside(child, parent) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('../') && !path.startsWith('..\\') && !isAbsolute(path));
}

function readResponses(directory) {
  if (!existsSync(directory)) fail('The input directory does not exist.');
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.') && !/^(?:thumbs\.db|desktop\.ini)$/i.test(entry.name))
    .sort((left, right) => (left.name < right.name ? -1 : 1));
  return entries.map((entry) => {
    if (!entry.isFile() || !/\.json$/i.test(entry.name)) {
      fail(`${entry.name}: the input directory may hold only saved .json responses.`);
    }
    return { name: entry.name, text: readFileSync(join(directory, entry.name), 'utf8') };
  });
}

function readMembershipMap(path, statuses) {
  if (path === undefined) return membershipMap(undefined, statuses);
  if (!existsSync(path)) fail('The membership map file does not exist.');
  let overrides;
  try {
    overrides = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    fail('The membership map is not valid JSON.');
  }
  return membershipMap(overrides, statuses);
}

function readExistingEmails(paths, contract) {
  const emails = new Set();
  for (const path of paths) {
    if (!existsSync(path)) fail('An --existing path does not exist.');
    const files = statSync(path).isDirectory()
      ? readdirSync(path, { recursive: true }).filter((name) => /\.csv$/i.test(name)).sort().map((name) => join(path, name))
      : [path];
    if (files.length === 0) fail('An --existing directory has no CSV files. Unzip a downloaded export there first.');
    for (const file of files) {
      // The date check is irrelevant here, so the latest possible day keeps every row valid.
      const { model, errors } = contract.parsePeopleImport(readFileSync(file), { today: '9999-12-31' });
      if (model === null || errors.length > 0) {
        fail(`${basename(file)}: this is not an unchanged file from Admin -> People -> Export.`);
      }
      for (const person of model.people) emails.add(contract.normalizeEmail(person.email) ?? person.email);
    }
  }
  return emails;
}

function writeResults(directory, { files, skippedCsv, report }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const present = readdirSync(directory);
  if (present.some((name) => !GENERATED.test(name))) {
    fail('The output directory holds files this command did not write. Choose an empty directory.');
  }
  // A shorter result must not leave higher-numbered files from an earlier run behind.
  for (const name of present) rmSync(join(directory, name));
  const write = (name, text) => writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o600 });
  for (const file of files) write(file.name, file.text);
  // People open this one in a spreadsheet, and Excel needs the mark to read non-Latin names.
  write(SKIPPED, `\uFEFF${skippedCsv}`);
  write(REPORT, `${JSON.stringify(report, null, 2)}\n`);
}

function summary(report) {
  const counts = (entries) => Object.entries(entries).map(([code, count]) => `    ${code}: ${count}`);
  const section = (title, entries) => (Object.keys(entries).length === 0 ? [] : [`  ${title}`, ...counts(entries)]);
  const { read, ready, campuses, skipped, membership, notices } = report;
  const unmapped = membership.unmapped.reduce((total, entry) => total + entry.count, 0);
  return [
    `Read ${read.people} people (${read.active_people} active, ${read.inactive_people} inactive) and ${read.households} households.`,
    `Wrote ${ready.files} import file(s): ${ready.people} people, ${ready.dependents} dependents, ${ready.households} households.`,
    ...(campuses.selected === null ? [] : [
      `Left out for other campuses: ${campuses.left_out.people} people, ${campuses.left_out.dependents} dependents, ${campuses.left_out.households} households.`,
    ]),
    ...section('Skipped people:', skipped.people),
    ...section('Skipped households:', skipped.households),
    ...section('Household links not carried:', skipped.household_links),
    ...section('Notices:', notices),
    ...(notices.campus_not_carried === undefined ? [] : [
      `  These people belong to more than one campus, and an import puts everyone into one. ${REPORT} lists`,
      '  the campuses; convert once for each with --campus.',
    ]),
    ...(unmapped === 0 ? [] : [
      `  ${membership.unmapped.length} membership value(s) used by ${unmapped} people are not mapped and would import as visitor.`,
      `  They are listed in ${REPORT}. Map them with --membership-map before you upload: an import cannot be updated later.`,
    ]),
    `Review ${REPORT} and ${SKIPPED} in the output directory before you upload the files.`,
  ].join('\n');
}

export async function run(argv, { cwd = process.cwd(), log = console.log } = {}) {
  const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
    help: { type: 'boolean' },
    input: { type: 'string' },
    output: { type: 'string' },
    'membership-map': { type: 'string' },
    existing: { type: 'string', multiple: true },
    campus: { type: 'string', multiple: true },
    'max-rows': { type: 'string' },
    'as-of': { type: 'string' },
  } });
  if (values.help) { log(HELP); return; }

  const contract = await loadImportContract();
  const limit = contract.PEOPLE_IMPORT_LIMITS.maxDataRows;
  const maxRows = values['max-rows'] === undefined ? limit : Number(values['max-rows']);
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > limit) fail(`--max-rows must be a whole number from 1 to ${limit}.`);
  const asOf = values['as-of'];
  if (asOf !== undefined && !contract.isValidDateStr(asOf)) fail('--as-of must be a real date written as YYYY-MM-DD.');

  const campuses = values.campus ?? [];
  if (campuses.some((id) => id !== NO_CAMPUS && !/^[1-9]\d{0,19}$/.test(id))) {
    fail(`--campus must be a campus id from ${REPORT}, or "${NO_CAMPUS}".`);
  }

  const at = (value, fallback) => (value === undefined ? resolve(ROOT, fallback) : resolve(cwd, value));
  const input = assertPrivateDirectory(at(values.input, `${BASE}/raw`), 'input');
  const output = assertPrivateDirectory(at(values.output, `${BASE}/csv`), 'output');
  if (isInside(output, input) || isInside(input, output)) fail('Keep the input and output in two separate directories.');

  const result = convertExport(readExport(readResponses(input)), contract, {
    membership: readMembershipMap(values['membership-map'] && resolve(cwd, values['membership-map']), contract.MEMBERSHIP_STATUSES),
    existingEmails: readExistingEmails((values.existing ?? []).map((path) => resolve(cwd, path)), contract),
    maxRows,
    asOf,
    campuses,
  });
  writeResults(output, result);
  log(summary(result.report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch((error) => {
    // Unexpected errors can quote file content, so only their type is shown.
    const known = error instanceof ConversionError || String(error?.code).startsWith('ERR_PARSE_ARGS');
    console.error(`Planning Center convert: ${known ? error.message : `unexpected ${error?.code ?? error?.name ?? 'error'}`}`);
    console.error('The output directory may still hold files from an earlier run. Do not upload them.');
    process.exitCode = 1;
  });
}
