import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createKnownUnhandledErrorFilter, installKnownUnhandledFilter } from '../../e2e/knownUnhandled';
import {
  discoverPostgresCfReaderFrames,
  ignoreKnownUnhandledError as ignoreConfiguredUnhandledError,
} from '../../e2e/knownUnhandledConfig';

function rejectionEvent(reason: unknown): Event & { reason: unknown } {
  const event = new Event('unhandledrejection', { cancelable: true }) as Event & {
    reason: unknown;
  };
  Object.defineProperty(event, 'reason', { value: reason });
  return event;
}

const EXPECTED_CI_WORKFLOW_SHA256 =
  'f202fd5c6eb57f88e59235b9bbead861efb7723ed3bb0b5bb7d258b21f7d531b';

function normalizeWorkflowSource(source: string): string {
  return source.replaceAll('\r\n', '\n');
}

const workflowSource = readFileSync('.github/workflows/ci.yml', 'utf8');
const workflow = normalizeWorkflowSource(workflowSource);

// Any CI workflow modification must be reviewed and this hash updated deliberately.
function validateCiWorkflow(workflow: string): void {
  expect(createHash('sha256').update(workflow.replaceAll('\r\n', '\n')).digest('hex')).toBe(
    EXPECTED_CI_WORKFLOW_SHA256,
  );
}

const APPROVED_ACTIONS = new Set(['actions/checkout@v7', 'actions/setup-node@v7']);
const REQUIRED_CHECK = 'build-test';
const MAX_JOB_TIMEOUT_MINUTES = 15;

/** Job name → that job's YAML block, in workflow order. */
function workflowJobs(source: string): Map<string, string> {
  const jobsIndex = source.indexOf('\njobs:\n');
  if (jobsIndex < 0) throw new Error('workflow has no jobs section');
  const body = source.slice(jobsIndex + '\njobs:\n'.length);
  const jobs = new Map<string, string>();
  const starts = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];
  starts.forEach((match, index) => {
    const end = index + 1 < starts.length ? starts[index + 1].index : body.length;
    jobs.set(match[1], body.slice(match.index, end));
  });
  return jobs;
}

function executableLines(source: string): string {
  return source
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

// The properties that keep this public workflow safe to run for any fork: it can
// only read the repository, runs only reviewed actions, never deploys or
// publishes, has no secrets, bounds every job, and reports through one required
// check that fails unless every other job succeeded. Unlike the hash above, these
// hold across deliberate edits, so they describe WHY a changed workflow is still
// acceptable.
function assertWorkflowContract(source: string): void {
  const executable = executableLines(source);
  const jobs = workflowJobs(source);

  expect(source).toContain('\npermissions:\n  contents: read\n\njobs:\n');
  expect(executable.match(/^\s*permissions:/gm)).toHaveLength(1);
  expect(executable).not.toMatch(/:\s*write\b/);
  expect(executable).not.toMatch(/\bsecrets\./);
  expect(executable).not.toContain('pull_request_target');

  const actions = [...executable.matchAll(/^\s*(?:- )?uses:\s*(\S+)\s*$/gm)].map((match) => match[1]);
  expect(actions.length).toBeGreaterThan(0);
  for (const action of actions) expect(APPROVED_ACTIONS.has(action), action).toBe(true);

  expect(executable).not.toMatch(
    /npm\s+(?:run\s+)?(?:deploy|release)\b|npm\s+publish\b|(?:npx\s+)?wrangler\s+deploy\b|gh\s+release\b/i,
  );

  expect([...jobs.keys()]).toContain(REQUIRED_CHECK);
  for (const [name, block] of jobs) {
    expect(block, name).toContain('\n    runs-on: ubuntu-latest\n');
    const timeout = block.match(/^ {4}timeout-minutes: (\d+)$/m)?.[1];
    expect(timeout, `${name} needs a job timeout`).toBeDefined();
    expect(Number(timeout), name).toBeLessThanOrEqual(MAX_JOB_TIMEOUT_MINUTES);
  }

  const gate = jobs.get(REQUIRED_CHECK) ?? '';
  const needs = gate.match(/^ {4}needs: \[([^\]]*)\]$/m)?.[1].split(',').map((name) => name.trim());
  expect(needs?.slice().sort()).toEqual([...jobs.keys()].filter((name) => name !== REQUIRED_CHECK).sort());
  expect(gate).toContain('\n    if: ${{ always() }}\n');
  expect(gate).toContain("RESULTS: ${{ join(needs.*.result, ' ') }}");
  expect(gate).toContain('[ "$result" = "success" ] || exit 1');
}

describe('test runner hardening', () => {
  it('does not mask missing tests or arbitrary unhandled errors', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    const d1Config = readFileSync('vitest.e2e.config.ts', 'utf8');
    const pgConfig = readFileSync('vitest.e2e.pg.config.ts', 'utf8');

    expect(pkg.scripts.test).toBe('vitest run');
    expect(d1Config).not.toContain('dangerouslyIgnoreUnhandledErrors');
    expect(pgConfig).not.toContain('dangerouslyIgnoreUnhandledErrors');
    expect(d1Config).toContain('onUnhandledError: ignoreKnownUnhandledError');
    expect(pgConfig).toContain('onUnhandledError: ignoreKnownUnhandledError');
  });

  it('prevents only the reproducible es-module-lexer WebAssembly rejection', () => {
    const target = new EventTarget();
    installKnownUnhandledFilter(target);

    const known = rejectionEvent(
      new WebAssembly.CompileError(
        'WebAssembly.compile(): Wasm code generation disallowed by embedder',
      ),
    );
    const unrelated = rejectionEvent(new Error('database credentials were rejected'));

    expect(target.dispatchEvent(known)).toBe(false);
    expect(known.defaultPrevented).toBe(true);
    expect(target.dispatchEvent(unrelated)).toBe(true);
    expect(unrelated.defaultPrevented).toBe(false);
  });

  it.each([
    ['legacy cancellation', Error, 'Stream was cancelled.'],
    ['closed socket', TypeError, 'This socket has been closed.'],
  ] as const)('limits the Postgres %s exception to the postgres.js CF reader', (_label, ErrorType, message) => {
    const target = new EventTarget();
    installKnownUnhandledFilter(target);
    const postgresCancellation = new ErrorType(message);
    postgresCancellation.stack =
      `${ErrorType.name}: ${message}\n    at read (node_modules/postgres/cf/polyfills.js:201:33)`;
    const unrelatedCancellation = new ErrorType(message);
    unrelatedCancellation.stack =
      `${ErrorType.name}: ${message}\n    at read (src/lib/unrelated-reader.ts:10:2)`;
    const unrelatedBundledCancellation = new ErrorType(message);
    unrelatedBundledCancellation.stack =
      `${ErrorType.name}: ${message}\n    at read (/workspace/dist/server/chunks/modules_unrelated.mjs:42:7)`;
    const known = rejectionEvent(postgresCancellation);
    const unrelated = rejectionEvent(unrelatedCancellation);
    const unrelatedBundled = rejectionEvent(unrelatedBundledCancellation);

    expect(target.dispatchEvent(known)).toBe(false);
    expect(known.defaultPrevented).toBe(true);
    expect(target.dispatchEvent(unrelated)).toBe(true);
    expect(unrelated.defaultPrevented).toBe(false);
    expect(target.dispatchEvent(unrelatedBundled)).toBe(true);
    expect(unrelatedBundled.defaultPrevented).toBe(false);
  });

  it.each([
    ['wrong error type', new Error('This socket has been closed.'), 'read'],
    ['wrong cancellation type', new TypeError('Stream was cancelled.'), 'read'],
    ['different socket failure', new TypeError('Socket connection failed.'), 'read'],
    ['extra error detail', new TypeError('This socket has been closed. Query failed.'), 'read'],
    ['socket write failure', new TypeError('This socket has been closed.'), 'write'],
  ])('preserves an unrelated postgres failure: %s', (_label, reason, frame) => {
    const target = new EventTarget();
    installKnownUnhandledFilter(target);
    reason.stack = `${reason.name}: ${reason.message}\n    at ${frame} (node_modules/postgres/cf/polyfills.js:201:33)`;
    const event = rejectionEvent(reason);
    expect(target.dispatchEvent(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
  });

  it('derives an exact bundled postgres.js reader frame from dependency-specific code', () => {
    const root = mkdtempSync(join(tmpdir(), 'postgres-bundle-'));
    const chunks = join(root, 'dist/server/chunks');
    mkdirSync(chunks, { recursive: true });
    const bundle = [
      'const unrelated = true;',
      'async function read() {',
      '  try {',
      '    let done, value;',
      '    while ({done, value} = await tcp.reader.read(), !done) tcp.emit("data", Buffer.from(value));',
      '  } catch (err) {',
      '    error(err);',
      '  }',
      '}',
    ].join('\n');
    writeFileSync(join(chunks, 'modules_probe.mjs'), bundle);

    const frames = discoverPostgresCfReaderFrames(root);
    expect([...frames]).toEqual([
      'dist/server/chunks/modules_probe.mjs:5:28',
    ]);
    const filter = createKnownUnhandledErrorFilter(frames);
    for (const reason of [new Error('Stream was cancelled.'), new TypeError('This socket has been closed.')]) {
      reason.stack = `${reason.name}: ${reason.message}\n    at read (/workspace/dist/server/chunks/modules_probe.mjs:5:28)`;
      expect(filter(reason)).toBe(false);
      reason.stack = `${reason.name}: ${reason.message}\n    at read (/workspace/dist/server/chunks/modules_probe.mjs:5:29)`;
      expect(filter(reason)).toBeUndefined();
    }
    // The configured filter is generated from the real current build and must
    // not infer arbitrary bundled read frames from the error text alone.
    const unrelated = new Error('Stream was cancelled.');
    unrelated.stack =
      'Error: Stream was cancelled.\n    at read (/workspace/dist/server/chunks/modules_other.mjs:5:27)';
    expect(ignoreConfiguredUnhandledError(unrelated)).toBeUndefined();
  });

  it('accepts a successful Vitest JSON report with the required tests and no skips', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vitest-report-'));
    const report = join(dir, 'report.json');
    writeFileSync(
      report,
      JSON.stringify({
        success: true,
        numPassedTests: 3,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 0,
        numTotalTests: 3,
      }),
    );

    const output = execFileSync(
      process.execPath,
      ['scripts/ci/assert-vitest-json.mjs', report, '3'],
      { encoding: 'utf8' },
    );
    expect(output).toContain('verified 3 passing tests and zero skips');
  });

  it.each([
    ['failed', { success: false, numPassedTests: 2, numFailedTests: 1, numPendingTests: 0, numTotalTests: 3 }],
    ['skipped', { success: true, numPassedTests: 2, numFailedTests: 0, numPendingTests: 1, numTotalTests: 3 }],
    ['too few', { success: true, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTotalTests: 1 }],
  ])('rejects a %s Vitest JSON report', (_label, body) => {
    const dir = mkdtempSync(join(tmpdir(), 'vitest-report-'));
    const report = join(dir, 'report.json');
    writeFileSync(report, JSON.stringify(body));

    expect(() =>
      execFileSync(process.execPath, ['scripts/ci/assert-vitest-json.mjs', report, '2'], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    ).toThrow();
  });

  it.each([
    ['array report', []],
    ['null report', null],
    ['string report', 'not an object'],
    ['string counter', { success: true, numPassedTests: '2', numFailedTests: 0, numPendingTests: 0, numTotalTests: 2 }],
    ['boolean counter', { success: true, numPassedTests: true, numFailedTests: 0, numPendingTests: 0, numTotalTests: 1 }],
    ['null counter', { success: true, numPassedTests: null, numFailedTests: 0, numPendingTests: 0, numTotalTests: 0 }],
    ['missing counter', { success: true, numPassedTests: 2, numPendingTests: 0, numTotalTests: 2 }],
    ['negative counter', { success: true, numPassedTests: 2, numFailedTests: -1, numPendingTests: 0, numTotalTests: 1 }],
    ['fractional counter', { success: true, numPassedTests: 2.5, numFailedTests: 0, numPendingTests: 0, numTotalTests: 2.5 }],
    ['NaN-like counter', { success: true, numPassedTests: 'NaN', numFailedTests: 0, numPendingTests: 0, numTotalTests: 0 }],
    ['inconsistent total', { success: true, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTotalTests: 3 }],
    ['string success', { success: 'true', numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTotalTests: 2 }],
    ['invalid todo', { success: true, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: '0', numTotalTests: 2 }],
  ])('rejects malformed Vitest JSON: %s', (_label, body) => {
    const dir = mkdtempSync(join(tmpdir(), 'vitest-report-'));
    const report = join(dir, 'report.json');
    writeFileSync(report, JSON.stringify(body));

    expect(() =>
      execFileSync(process.execPath, ['scripts/ci/assert-vitest-json.mjs', report, '2'], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    ).toThrow();
  });

  it('makes documentation and every non-skipping report mandatory in CI', () => {
    expect(workflow).toContain('npm run docs:check');
    expect(workflow).toContain('npx vitest run --project installer ${{ matrix.files }} --reporter=default --reporter=json --outputFile.json=.tmp/installer.json');
    expect(workflow).toContain('node scripts/ci/assert-vitest-json.mjs .tmp/installer.json 1');
    expect(workflow).toContain('npx vitest run --project installer test/setup/clean-room-pg.test.ts --reporter=default --reporter=json --outputFile.json=.tmp/setup-pg.json');
    expect(workflow).toContain('node scripts/ci/assert-vitest-json.mjs .tmp/setup-pg.json 1');
    expect(workflow).toContain('npx vitest run --project pg --reporter=default --reporter=json --outputFile.json=.tmp/pg.json');
    expect(workflow).toContain('node scripts/ci/assert-vitest-json.mjs .tmp/pg.json 1');
    expect(workflow).toMatch(/mkdirSync\('\.tmp', \{ recursive: true \}\)/);
  });

  it('runs the unit, type, build, smoke, and end-to-end layers', () => {
    for (const command of [
      'run: npm run test:unit',
      'run: npm run tokens:check',
      'run: npm run check',
      'run: npm run build',
      'run: bash scripts/smoke.sh',
      'run: npm run test:e2e',
      'run: npm run test:e2e:pg',
      'run: npm run db:migrate:supabase',
      'run: npm run db:seed:supabase',
    ]) {
      expect(workflow, command).toContain(`        ${command}\n`);
    }
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    // The fast script must name whole projects, so no test file can fall outside CI:
    // node + workers here, installer and pg in their own jobs.
    expect(pkg.scripts['test:unit']).toBe('vitest run --project node --project workers');
    expect(pkg.scripts['test:installer']).toBe('vitest run --project installer');
    const vitestConfig = readFileSync('vitest.config.ts', 'utf8');
    expect([...vitestConfig.matchAll(/name: '([a-z]+)'/g)].map((match) => match[1]).sort()).toEqual([
      'installer',
      'node',
      'pg',
      'workers',
    ]);
  });

  it('runs every installer proof under test/setup in exactly one CI job', () => {
    const proofs = readdirSync('test/setup').filter((name) => name.endsWith('.test.ts'));
    expect(proofs.length).toBeGreaterThan(0);
    for (const proof of proofs) {
      const mentions = workflow.split(`test/setup/${proof}`).length - 1;
      expect(mentions, proof).toBe(1);
    }
  });

  it('uses the current major versions of the checkout and Node setup actions', () => {
    expect(workflow).toContain('actions/checkout@v7');
    expect(workflow).toContain('actions/setup-node@v7');
    expect(workflow).not.toContain('actions/checkout@v4');
    expect(workflow).not.toContain('actions/setup-node@v4');
  });

  it('uses the exact Node version that satisfies the package engine lower bound', () => {
    const exactVersion = readFileSync('.nvmrc', 'utf8').trim();
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      engines: { node: string };
    };

    expect(exactVersion).toBe('26.14.0');
    expect(pkg.engines.node).toBe('>=26.14.0');
    expect(pkg.engines.node).toBe(`>=${exactVersion}`);
    const setupNode =
      'uses: actions/setup-node@v7\n        with:\n          node-version-file: .nvmrc\n          cache: npm\n';
    const installingJobs = [...workflowJobs(workflow).values()].filter((block) => block.includes('npm ci'));
    expect(installingJobs.length).toBeGreaterThan(0);
    for (const block of installingJobs) expect(block).toContain(setupNode);
    expect(workflow.split('actions/setup-node@').length).toBe(workflow.split(setupNode).length);
    expect(workflow).not.toMatch(/^\s*node-version:\s/m);
  });

  it('deduplicates pull request runs without cancelling main pushes', () => {
    const concurrencyIndex = workflow.indexOf('\nconcurrency:\n');
    const jobsIndex = workflow.indexOf('\njobs:\n');
    const cancelEvent = workflow.match(
      /cancel-in-progress: \$\{\{ github\.event_name == '([^']+)' \}\}/,
    )?.[1];

    expect(concurrencyIndex).toBeGreaterThan(-1);
    expect(concurrencyIndex).toBeLessThan(jobsIndex);
    expect(workflow).toContain(
      'group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
    );
    expect(cancelEvent).toBe('pull_request');
  });

  it('keeps the read-only, no-deploy, bounded, single-gate workflow contract', () => {
    assertWorkflowContract(workflow);
    expect([...workflowJobs(workflow).keys()]).toEqual([
      'static',
      'unit',
      'installer',
      'e2e',
      'postgres',
      'postgres-e2e',
      REQUIRED_CHECK,
    ]);
  });

  it('gives both Postgres jobs the reviewed service container', () => {
    const service = [
      '    services:',
      '      postgres:',
      '        image: postgres:16',
      '        env:',
      '          POSTGRES_USER: postgres',
      '          POSTGRES_PASSWORD: postgres',
      '          POSTGRES_DB: postgres',
      '        ports:',
      '          - 5432:5432',
      '',
    ].join('\n');
    const jobs = workflowJobs(workflow);
    for (const name of ['postgres', 'postgres-e2e']) expect(jobs.get(name), name).toContain(service);
    expect(workflow.split('    services:\n').length - 1).toBe(2);
    for (const url of workflow.match(/postgres:\/\/\S+/g) ?? []) {
      expect(url).toBe('postgres://postgres:postgres@localhost:5432/postgres');
    }
  });

  it('gives the Postgres end-to-end step its own ten-minute limit', () => {
    expect(workflow).toContain(
      '      - name: End-to-end tests (Postgres worker)\n        # Normally about a minute; fail fast and name the step if a run ever stalls.\n        timeout-minutes: 10\n        run: npm run test:e2e:pg\n',
    );
  });

  it('matches the exact reviewed CI workflow source', () => {
    validateCiWorkflow(workflow);
  });

  it('accepts the exact workflow source with CRLF line endings', () => {
    const crlfFixture = workflow.replaceAll('\n', '\r\n');

    expect(() => validateCiWorkflow(crlfFixture)).not.toThrow();
    expect(() => assertWorkflowContract(normalizeWorkflowSource(crlfFixture))).not.toThrow();
  });

  it('does not contain deployment, release, or publish commands', () => {
    expect(executableLines(workflow)).not.toMatch(
      /npm\s+(?:run\s+)?(?:deploy|release)\b|npm\s+publish\b|(?:npx\s+)?wrangler\s+deploy\b|gh\s+release\b/i,
    );
  });

  // Each mutation is a way the workflow could become unsafe or stop gating merges.
  // The contract must reject it on its own merits; the hash would reject any edit.
  it.each([
    [
      'job-level write permission',
      (source: string) =>
        source.replace('    runs-on: ubuntu-latest', '    permissions:\n      id-token: write\n    runs-on: ubuntu-latest'),
    ],
    [
      'workflow write permission',
      (source: string) => source.replace('  contents: read', '  contents: write'),
    ],
    [
      'removed workflow permissions',
      (source: string) => source.replace('\npermissions:\n  contents: read\n', '\n'),
    ],
    [
      'unapproved action',
      (source: string) =>
        source.replace(
          '      - name: Install dependencies',
          '      - name: Unapproved action\n        uses: example/action@v1\n\n      - name: Install dependencies',
        ),
    ],
    [
      'checkout major change',
      (source: string) => source.replace('actions/checkout@v7', 'actions/checkout@v6'),
    ],
    [
      'secret reference',
      (source: string) =>
        source.replace('        run: npm run test:unit', '        run: npm run test:unit\n        env:\n          TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}'),
    ],
    [
      'privileged pull request trigger',
      (source: string) => source.replace('  pull_request:\n', '  pull_request_target:\n'),
    ],
    [
      'deployment command suffix',
      (source: string) => source.replace('        run: npm run test:unit', '        run: npm run test:unit && npm run deploy'),
    ],
    [
      'deployment command plain-scalar continuation',
      (source: string) =>
        source.replace('        run: npm run test:unit', '        run: npm run test:unit\n          && npx wrangler deploy'),
    ],
    [
      'release command suffix',
      (source: string) => source.replace('        run: npm run test:unit', '        run: npm run test:unit && gh release create v1'),
    ],
    [
      'npm publish command suffix',
      (source: string) => source.replace('        run: npm run test:unit', '        run: npm run test:unit && npm publish'),
    ],
    [
      'job without a timeout',
      (source: string) => source.replace('  unit:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n', '  unit:\n    runs-on: ubuntu-latest\n'),
    ],
    [
      'unbounded job timeout',
      (source: string) => source.replace('  unit:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n', '  unit:\n    runs-on: ubuntu-latest\n    timeout-minutes: 360\n'),
    ],
    [
      'job missing from the required check',
      (source: string) => source.replace('needs: [static, unit, installer, e2e, postgres, postgres-e2e]', 'needs: [static, unit, installer, e2e, postgres]'),
    ],
    [
      'new job outside the required check',
      (source: string) =>
        source.replace(
          '  # The single required status check.',
          '  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - name: Extra\n        run: echo extra\n\n  # The single required status check.',
        ),
    ],
    [
      'required check that skips after a failure',
      (source: string) => source.replace('    if: ${{ always() }}\n', ''),
    ],
    [
      'required check that ignores results',
      (source: string) => source.replace('            [ "$result" = "success" ] || exit 1\n', '            echo "$result"\n'),
    ],
    [
      'renamed required check',
      (source: string) => source.replace('\n  build-test:\n', '\n  gate:\n'),
    ],
  ])('rejects an unsafe CI workflow mutation: %s', (_label, mutate) => {
    const mutated = mutate(workflow);

    expect(mutated).not.toBe(workflow);
    expect(() => assertWorkflowContract(mutated)).toThrow();
    expect(() => validateCiWorkflow(mutated)).toThrow();
  });
});
