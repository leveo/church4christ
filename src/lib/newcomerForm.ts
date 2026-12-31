// Shared by the public newcomer form and the form that staff fill in: phone numbers as
// people write them, the message next to each field, and one card for a repeated submit.
import { keyedHash } from './newcomerHttp';
import type { NewcomerValidationIssue, ValidatedNewcomerIntake } from './newcomerValidation';

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Direction marks that phones add when a number is copied from the contact list. */
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The number with + and the country code, or the input unchanged when that is not certain.
 * The unchanged input then fails validation, and the form asks for + and the country code: a
 * wrong guess would store a number that reaches somebody else, or nobody.
 */
export function internationalPhone(raw: string, countryCode: string): string {
  const text = raw.normalize('NFKC').replace(DIRECTION_MARKS, '').trim();
  if (text.startsWith('+')) return text.replaceAll('/', ' ').replace(/^(\+[\d ]{1,5})\(0\)/, '$1');
  if (!/^[\d ()\-./]+$/.test(text)) return raw;
  const digits = text.replace(/\D/g, '');
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  if (countryCode === '1') {
    // Eleven digits in one block can be a mobile number of another country (China: 13x...).
    const national = /^1[ ().\-/]+\d{3}\D/.test(text) && digits.length === 11 ? digits.slice(1) : digits;
    return /^[2-9]\d{2}[2-9]\d{6}$/.test(national) ? `+1${national}` : raw;
  }
  // Italian numbers keep their first zero; elsewhere it is only dialled inside the country.
  const national = countryCode === '39' ? digits : digits.replace(/^0/, '');
  const hasCountryCode = national.startsWith(countryCode) && national.length > 10 && !digits.startsWith('0');
  return national.length < 6 || hasCountryCode ? raw : `+${countryCode}${national}`;
}

/** The translation key of the message for each form field; empty when no field explains the failure. */
export function newcomerFieldMessages(issues: readonly NewcomerValidationIssue[]): Record<string, string> {
  const messages: Record<string, string> = {};
  const set = (field: string, key: string) => { messages[field] ??= key; };
  for (const { code, field, fieldId } of issues) {
    if (code === 'newcomer_contact_required') set('email', 'newcomers.contactHelp');
    else if (field === 'name') set('name', code === 'newcomer_name_required' ? 'errors.required' : 'newcomers.errName');
    else if (field === 'email') set('email', 'errors.emailInvalid');
    else if (field === 'phone') set('phone', 'newcomers.errPhone');
    else if (field === 'visitDate') set('visit_date', 'errors.dateFormat');
    else if (field === 'serviceTypeId') set('service_type_id', 'errors.invalidOption');
    else if (field === 'contactConsent') set('contact_consent', 'errors.required');
    else if (field === 'answers' && fieldId) {
      set(`answer_${fieldId}`, code === 'newcomer_answer_required' ? 'errors.required'
        : code === 'newcomer_answer_option_invalid' ? 'errors.invalidOption' : 'errors.tooLong');
    }
  }
  return messages;
}

/**
 * The id of a card. The same page sent twice with the same content gives the same id, so a
 * double click stores one card. Changed content, or the form opened again, gives a new one.
 */
export async function newcomerCardId(
  secret: string, campusId: number, token: string | undefined, intake: ValidatedNewcomerIntake,
): Promise<string> {
  if (!token || !TOKEN.test(token)) return crypto.randomUUID();
  const hash = await keyedHash(secret, `card\0${campusId}\0${token}\0${JSON.stringify(intake)}`);
  const variant = '89ab'[Number.parseInt(hash[16], 16) % 4];
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
