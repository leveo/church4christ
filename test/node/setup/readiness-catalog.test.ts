import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  validateReadinessCatalog,
  productionReadinessCodes,
} from '../../../scripts/lib/validate-readiness-catalog.mjs';
import {
  doctorExitCode,
  result,
  summarizeReadiness,
} from '../../../scripts/setup/readiness.mjs';

const catalog = JSON.parse(readFileSync('config/readiness.json', 'utf8'));

describe('shared readiness catalog', () => {
  it('has the strict bilingual selector and surface schema with stable required ids', () => {
    expect(validateReadinessCatalog(catalog)).toBe(catalog);
    expect(catalog.schemaVersion).toBe(1);
    expect(catalog.checks.map((entry: { id: string }) => entry.id)).toEqual(expect.arrayContaining([
      'identity', 'locales', 'service-times', 'admin-grants', 'people-migration',
      'newcomer-owner', 'attendance-checkin-mapping', 'origin-domain-email',
      'routes-jobs', 'backups', 'restore-drill',
    ]));
  });

  it('points both recovery checks to the restore guide in every language', () => {
    const files = readdirSync('src/i18n/catalog').filter((file) => file.endsWith('.json'));
    expect(files).toHaveLength(10);
    for (const id of ['backups', 'restore-drill']) {
      const { remediation } = catalog.checks.find((entry: { id: string }) => entry.id === id);
      const texts = [remediation.en, remediation.zh, ...files.map((file) =>
        JSON.parse(readFileSync('src/i18n/catalog/' + file, 'utf8')).readiness[id].remediation)];
      for (const text of texts) {
        expect(text).toContain('docs/restore.md');
        expect(text).toContain(id === 'backups' ? '.manifest.json' : 'npm run restore');
      }
    }
  });

  it('gives every language a Supabase text that keeps npm run restore and backup to what they accept', () => {
    const files = readdirSync('src/i18n/catalog').filter((file) => file.endsWith('.json'));
    for (const [id, guide, command] of [
      ['restore-drill', 'docs/upgrade.md', 'npm run restore'],
      ['backups', 'docs/supabase-setup.md', 'npm run backup'],
    ]) {
      const check = catalog.checks.find((entry: { id: string }) => entry.id === id);
      const texts = [check.supabaseRemediation.en, check.supabaseRemediation.zh, ...files.map((file) =>
        JSON.parse(readFileSync('src/i18n/catalog/' + file, 'utf8')).readiness[id].supabaseRemediation)];
      for (const text of texts) {
        expect(text).toContain('Supabase');
        expect(text).toContain(guide);
        // The command comes after Supabase's own way and only for PostgreSQL.
        expect(text.indexOf('Supabase')).toBeLessThan(text.indexOf(command));
        expect(text).toContain('PostgreSQL');
        expect(text).not.toMatch(/\bD1\b/);
      }
    }
    const broken = structuredClone(catalog);
    delete broken.checks.find((entry: { id: string }) => entry.id === 'backups').supabaseRemediation.zh;
    expect(() => validateReadinessCatalog(broken)).toThrow(/bilingual copy/);
  });

  it('keeps acknowledgements of the recovery checks valid', () => {
    // A higher version makes every church confirm the check again, so raise it only on purpose.
    for (const id of ['backups', 'restore-drill']) {
      expect(catalog.checks.find((entry: { id: string }) => entry.id === id).manualVersion, id).toBe(1);
    }
  });

  it('accepts optional supported-language copy but still requires en and zh', () => {
    const extended = structuredClone(catalog);
    extended.checks[0].title.es = 'Identidad';
    expect(() => validateReadinessCatalog(extended)).not.toThrow();
    const unsupported = structuredClone(catalog);
    unsupported.checks[0].title.xx = 'Nope';
    expect(() => validateReadinessCatalog(unsupported)).toThrow(/bilingual copy/);
    const missing = structuredClone(catalog);
    delete missing.checks[0].description.zh;
    expect(() => validateReadinessCatalog(missing)).toThrow(/bilingual copy/);
  });

  it('catalogs every literal production adapter outcome including reserved exceptions', () => {
    const codes = new Set(catalog.checks.flatMap((entry: { legacyCodes: string[] }) => entry.legacyCodes));
    expect([...productionReadinessCodes(process.cwd())].filter((code) => !codes.has(code))).toEqual([]);
    for (const code of ['manifest.exception', 'config.exception', 'database.exception', 'services.exception']) {
      expect(codes.has(code), code).toBe(true);
    }
  });
});

describe('doctor JSON schema v2', () => {
  const check = (checkId: string, status: 'pass' | 'action_required' | 'manual' | 'not_applicable', severity: 'error' | 'warning' | 'info') =>
    result(checkId, status, severity, `${checkId}.legacy`, 'message', 'remediation');

  it('emits exact item fields and preserves legacy code', () => {
    const item = check('identity', 'pass', 'info');
    expect(Object.keys(item).sort()).toEqual(['checkId', 'code', 'message', 'remediation', 'severity', 'status'].sort());
    expect(summarizeReadiness([item])).toEqual({ schemaVersion: 2, status: 'ready', checks: [item] });
  });

  it('implements the approved normal and strict truth table', () => {
    const cases = [
      [check('identity', 'pass', 'info'), 'ready', 0, 0],
      [check('routes-jobs', 'not_applicable', 'info'), 'ready', 0, 0],
      [check('identity', 'action_required', 'error'), 'not-ready', 1, 1],
      [check('origin-domain-email', 'action_required', 'warning'), 'ready-with-limitations', 0, 1],
      [check('restore-drill', 'manual', 'info'), 'ready-with-limitations', 0, 1],
    ] as const;
    for (const [item, summary, normal, strict] of cases) {
      expect(summarizeReadiness([item]).status).toBe(summary);
      expect(doctorExitCode([item], false)).toBe(normal);
      expect(doctorExitCode([item], true)).toBe(strict);
    }
  });
});
