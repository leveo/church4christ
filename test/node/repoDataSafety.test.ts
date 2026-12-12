// The repository is public. Credentials belong in environment variables or bindings, and an
// installation's own data in `.church/`. This guard fails when a tracked file holds something
// that looks like a live credential, or when a place that holds local data could be committed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });

const BINARY = /\.(?:webp|png|jpe?g|gif|ico|woff2?|ttf|otf|pdf|zip|gz)$/i;

/** What a live credential looks like. A documented placeholder must not match. */
const CREDENTIALS: [string, RegExp][] = [
  ['a Stripe live key', /\b[sr]k_live_[0-9A-Za-z]{16,}/],
  ['a Stripe webhook secret', /\bwhsec_[0-9A-Za-z]{24,}/],
  ['a Resend key', /\bre_[0-9A-Za-z]{8,}_[0-9A-Za-z]{16,}/],
  ['a GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{30,}|\bgithub_pat_[0-9A-Za-z_]{40,}/],
  ['a Slack token', /\bxox[abprs]-[0-9A-Za-z-]{20,}/],
  ['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a signed token', /\beyJ[0-9A-Za-z_-]{15,}\.[0-9A-Za-z_-]{15,}\.[0-9A-Za-z_-]{10,}/],
  ['a bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{30,}/],
  // A password in a URL, unless it is a placeholder or the host is a local or reserved name.
  ['a database URL with a password', /\bpostgres(?:ql)?:\/\/[^:\s/'"`$]+:(?![[<{$])[^@\s'"`]{6,}@(?!(?:localhost|127\.0\.0\.1|(?:[\w-]+\.)*(?:test|example|invalid)|(?:[\w-]+\.)*example\.(?:com|org|net))(?=[:/?'"`\s]|$))/],
  ['a Cloudflare account or database id', /(?:account_id|CF_ACCOUNT_ID|D1_DATABASE_ID)["']?\s*[:=]\s*["'][0-9a-f]{32}["']/i],
];

function credentialsIn(text: string): string[] {
  return CREDENTIALS.filter(([, pattern]) => pattern.test(text)).map(([what]) => what);
}

describe('the public repository', () => {
  const tracked = git('ls-files', '-z').stdout.split('\0').filter(Boolean);

  it('lists its files', () => {
    expect(tracked.length).toBeGreaterThan(1000);
  });

  it('tracks no file that holds something like a live credential', () => {
    const found: string[] = [];
    for (const file of tracked) {
      if (BINARY.test(file)) continue;
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue; // deleted in the working tree
      }
      if (text.includes('\0')) continue;
      for (const what of credentialsIn(text)) found.push(`${file}: contains ${what}`);
    }
    expect(found, 'Move the value to an environment variable or a binding, and revoke it if it was real.').toEqual([]);
  }, 60_000);

  it('recognizes the credentials it looks for', () => {
    // Assembled here so that this file holds no such value itself.
    const samples = [
      ['sk', 'live', 'a1B2'.repeat(6)].join('_'),
      ['whsec', 'a1B2'.repeat(8)].join('_'),
      ['ghp', 'a1B2'.repeat(9)].join('_'),
      `${'-'.repeat(5)}BEGIN RSA PRIVATE KEY${'-'.repeat(5)}`,
      ['eyJ' + 'a1B2'.repeat(5), 'c3D4'.repeat(5), 'e5F6'.repeat(4)].join('.'),
      `Bearer ${'a1B2'.repeat(10)}`,
      `postgresql://postgres:${'a1B2c3'}${'d4'}@db.abcdefghijklmnop.supabase.co:5432/postgres`,
    ];
    for (const sample of samples) expect(credentialsIn(sample), sample.slice(0, 8)).not.toEqual([]);
    // Placeholders in the documentation and in tests stay allowed.
    expect(credentialsIn('postgresql://postgres.ref:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:5432/postgres')).toEqual([]);
    expect(credentialsIn("'postgres://ambient:secret@invalid/ambient'")).toEqual([]);
    expect(credentialsIn('"D1_DATABASE_ID": "your-d1-database-id"')).toEqual([]);
  });

  it('cannot commit local data or secrets by accident', () => {
    const local = [
      '.church/preferences.json',
      '.church/branding.json',
      '.church/imports/planning-center/raw/people-active-001.json',
      '.church/imports/planning-center/csv/people-001.csv',
      '.dev.vars',
      '.env',
      '.env.local',
      '.env.production',
    ];
    const committable = local.filter((path) => git('check-ignore', '-q', '--', path).status !== 0);
    expect(committable, 'Add these to .gitignore').toEqual([]);

    const present = tracked.filter((file) => /^\.church\/|(?:^|\/)\.dev\.vars$|(?:^|\/)\.env(?:\.(?!example$)[\w.-]+)?$/.test(file));
    expect(present, 'These hold local data or secrets and must not be tracked').toEqual([]);
  });
});
