import { plainText, t } from './i18n';
import { IDENTITY_CHALLENGE_MINUTES } from './identityAuth';
import { pickLocaleFromHeader, type SupportedLocale } from './locales';

/** Locale-free emailed links take their language from the request. Pass `locale` to follow the
 * site's language settings; its dictionary must be loaded already, because t() is synchronous.
 * This controls presentation only; token checks and successful redirects remain
 * in each route. Valid attendance retains the verified owner's saved language. */
export function tokenPagePresentation(
  request: Request,
  kind: 'auth' | 'invite' | 'emailChange' | 'attendance',
  state: 'confirm' | 'error',
  email = '',
  locale: SupportedLocale = pickLocaleFromHeader(request.headers.get('accept-language')),
  site: string = t(locale, 'site.name'),
) {
  const prefix = kind === 'attendance' ? 'attendance.invalid'
    : `${{ auth: 'auth', invite: 'auth.invite', emailChange: 'portal.emailChange' }[kind]}.${state}`;
  return {
    locale,
    title: t(locale, `${prefix}.title`),
    body: plainText(locale, `${prefix}.body`, { site, email, minutes: IDENTITY_CHALLENGE_MINUTES }),
    action: kind === 'attendance' ? '' : t(locale, `${prefix}.${state === 'confirm' ? 'button' : 'retry'}`),
    retryHref: `/${locale}/signin`,
  };
}
