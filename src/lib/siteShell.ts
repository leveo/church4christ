// The site settings every public page shows around its content: name, contact details,
// logo, menu, and the home page's hero image. The page, its layout, the header and the
// footer all need some of them, so one request reads them once, in one statement.
//
// The values belong to one request. Nothing here outlives it, so a saved setting shows on
// the next request and one campus can never be handed another campus's values. The
// middleware creates a new reader each time it resolves a campus; do not key a memo on
// the database handle instead, because in all-campus mode on D1 that handle is the
// binding itself, which every request of the isolate shares.
//
// Admin pages read the settings they save directly: they save and re-read in one request.
import type { AppDb } from './appDb';
import type { Locale } from './locales';
import { NAV_SETTING_KEY } from './nav';
import {
  HERO_IMAGE_SETTING_KEY,
  LOGO_IMAGE_SETTING_KEY,
  getSettings,
  siteIdentityFrom,
  siteIdentityKeys,
  type SiteIdentity,
} from './settings';

export interface SiteShell {
  identity: SiteIdentity;
  heroImageKey: string;
  logoImageKey: string;
  /** Raw `nav.items`, for resolveNavSetting. */
  navSetting: string;
}

export type SiteShellReader = (locale: Locale) => Promise<SiteShell>;

async function readSiteShell(db: AppDb, locale: Locale): Promise<SiteShell> {
  const rows = await getSettings(db, [
    ...siteIdentityKeys(locale),
    HERO_IMAGE_SETTING_KEY,
    LOGO_IMAGE_SETTING_KEY,
    NAV_SETTING_KEY,
  ]);
  return {
    identity: siteIdentityFrom(rows, locale),
    heroImageKey: rows[HERO_IMAGE_SETTING_KEY] ?? '',
    logoImageKey: rows[LOGO_IMAGE_SETTING_KEY] ?? '',
    navSetting: rows[NAV_SETTING_KEY] ?? '',
  };
}

/** A reader for one request. Concurrent callers share a read; a failed read is retried. */
export function createSiteShellReader(db: AppDb): SiteShellReader {
  const reads = new Map<Locale, Promise<SiteShell>>();
  return (locale) => {
    let read = reads.get(locale);
    if (!read) {
      read = readSiteShell(db, locale);
      reads.set(locale, read);
      read.catch(() => reads.delete(locale));
    }
    return read;
  };
}
