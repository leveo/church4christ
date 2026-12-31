import rawCatalog from '../../config/readiness.json';
import type { DbBackend } from './dbProvider';
import { catalogText } from './i18n';
import type { SupportedLocale } from './locales';

export type ReadinessStatus = 'pass' | 'action_required' | 'manual' | 'not_applicable';
export type ReadinessSeverity = 'error' | 'warning' | 'info';
export type ReadinessSurface = 'cli' | 'admin';
export type BilingualText = Readonly<{ en: string; zh: string }>;
export type ReadinessDefinition = Readonly<{
  id: string;
  category: 'foundation' | 'people' | 'operations';
  severity: ReadinessSeverity;
  selectors: Readonly<{ capabilities: readonly string[]; services: readonly string[] }>;
  surfaces: readonly ReadinessSurface[];
  title: BilingualText;
  description: BilingualText;
  remediation: BilingualText;
  /** Replaces `remediation` where the site runs on Supabase or another PostgreSQL server. */
  supabaseRemediation?: BilingualText;
  adminPath: string | null;
  manualVersion: number | null;
  legacyCodes: readonly string[];
}>;

export const READINESS_CATALOG = rawCatalog as Readonly<{ schemaVersion: 1; categories: readonly string[]; checks: readonly ReadinessDefinition[] }>;
export const READINESS_BY_ID = new Map(READINESS_CATALOG.checks.map((check) => [check.id, check]));
export const READINESS_BY_LEGACY_CODE = new Map(READINESS_CATALOG.checks.flatMap((check) => check.legacyCodes.map((code) => [code, check] as const)));
export const MANUAL_READINESS_IDS = new Set(READINESS_CATALOG.checks.filter((check) => check.manualVersion !== null).map((check) => check.id));

/** What to do about a check, in the reader's language and for the database this site uses. */
export function remediationText(checkId: string, backend: DbBackend, locale: SupportedLocale): string {
  const check = READINESS_BY_ID.get(checkId);
  if (!check) throw new TypeError(`unknown readiness check: ${checkId}`);
  return backend === 'supabase' && check.supabaseRemediation
    ? catalogText('readiness', checkId, 'supabaseRemediation', check.supabaseRemediation, locale)
    : catalogText('readiness', checkId, 'remediation', check.remediation, locale);
}
