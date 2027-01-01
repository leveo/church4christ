// What a link in an email does when it names a campus and the person who is signed in has no
// access to it: open as for somebody signed out, or refuse and say why. One choice for the whole
// installation, so callers pass the unscoped database, as for languages. The middleware asks only
// when such a link would be refused, so other pages pay nothing.
import type { AppDb } from './appDb';
import { refusalPage } from './blockedSubmission';
import type { CampusRow } from './campusDb';
import { t } from './i18n';
import type { Locale } from './locales';
import { escapeHtml } from './pageCampus';
import { getSetting, setSetting } from './settings';

export const CAMPUS_LINK_RULE_KEY = 'campus.email_links';
export const CAMPUS_LINK_RULES = ['open', 'refuse'] as const;
export type CampusLinkRule = (typeof CAMPUS_LINK_RULES)[number];

/** Anything but a stored `refuse` opens the link. */
export async function getCampusLinkRule(rawDb: AppDb): Promise<CampusLinkRule> {
  return (await getSetting(rawDb, CAMPUS_LINK_RULE_KEY)) === 'refuse' ? 'refuse' : 'open';
}

/** Returns false, and saves nothing, when the value is not one of the two choices. */
export async function saveCampusLinkRule(rawDb: AppDb, value: unknown): Promise<boolean> {
  if (!CAMPUS_LINK_RULES.some((rule) => rule === value)) return false;
  await setSetting(rawDb, CAMPUS_LINK_RULE_KEY, String(value));
  return true;
}

/**
 * The answer when the person who is signed in has no access to the campus of a link (`campusLink`)
 * or to the one this browser remembers (`campusRefused`), with two ways out. It names neither that
 * campus, nor the person, nor what the address is for; `own` are the person's open campuses.
 */
export function refusedCampus(
  request: Request, locale: Locale, own: Pick<CampusRow, 'slug' | 'name'>[], texts: 'campusLink' | 'campusRefused',
): Response {
  const button = (label: string) => `<button type="submit" style="font: inherit; padding: .6rem 1.2rem; cursor: pointer;">${escapeHtml(label)}</button>`;
  const choices = own.map(({ slug, name }) => `<form method="post" action="/campus/switch" style="margin: .5rem 0;">
<input type="hidden" name="campus" value="${escapeHtml(slug)}"><input type="hidden" name="next" value="/${locale}/">${button(name)}</form>`);
  return refusalPage(request, locale, t(locale, `${texts}.title`), `<p>${t(locale, `${texts}.body`)}</p>
<p>${t(locale, `${texts}.signOut`)}</p><form method="post" action="/signout">${button(t(locale, 'common.signOut'))}</form>
${choices.length ? `<p style="margin-top: 2rem;">${t(locale, 'campusLink.own')}</p>${choices.join('')}` : ''}`);
}
