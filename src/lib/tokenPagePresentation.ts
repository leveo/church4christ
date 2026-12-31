import { t } from './i18n';
import { IDENTITY_CHALLENGE_MINUTES } from './identityAuth';
import { pickLocaleFromHeader, type SupportedLocale } from './locales';

/** Locale-free emailed links take their language from the request. Pass `locale` to follow the
 * site's language settings; its dictionary must be loaded already, because t() is synchronous.
 * This controls presentation only; token checks and successful redirects remain
 * in each route. Valid attendance retains the verified owner's saved language. */
export function tokenPagePresentation(
  request: Request,
  kind: 'auth' | 'emailChange' | 'attendance',
  state: 'confirm' | 'error',
  email = '',
  locale: SupportedLocale = pickLocaleFromHeader(request.headers.get('accept-language')),
) {
  const prefix = kind === 'attendance' ? 'attendance.invalid'
    : `${kind === 'auth' ? 'auth' : 'portal.emailChange'}.${state}`;
  return {
    locale,
    title: t(locale, `${prefix}.title`),
    body: t(locale, `${prefix}.body`, { site: t(locale, 'site.name'), email, minutes: IDENTITY_CHALLENGE_MINUTES }),
    action: kind === 'attendance' ? '' : t(locale, `${prefix}.${state === 'confirm' ? 'button' : 'retry'}`),
    retryHref: `/${locale}/signin`,
  };
}
