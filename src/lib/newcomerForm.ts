// Shared by the public newcomer form and the form that staff fill in: phone numbers as
// people write them, the message next to each field, and one card for a repeated submit.
import type { AppDb } from './appDb';
import { keyedHash } from './newcomerHttp';
import type { NewcomerValidationIssue, ValidatedNewcomerIntake } from './newcomerValidation';
import { getSmsSettings } from './smsSettings';

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Direction marks that phones add when a number is copied from the contact list. */
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Countries where numbers at home start with a 0 that is not part of the international number. */
const LEADING_ZERO = [
  '20', '27', '31', '32', '33', '40', '41', '43', '44', '46', '49', '58', '60', '61', '62', '63', '64', '66', '82', '84', '90',
  '92', '94', '95', '212', '213', '233', '234', '251', '254', '255', '256', '263', '353', '358', '359', '380', '381', '385', '386',
  '421', '593', '595', '880', '886', '961', '962', '966', '971', '972', '977',
];
/** National numbers for each country calling code; group 1 follows the code. Other codes are never guessed. */
const NATIONAL: Record<string, RegExp> = {
  ...Object.fromEntries(LEADING_ZERO.map((code) => [code, /^0([1-9]\d{6,11})$/])),
  '7': /^8?([3-9]\d{9})$/,
  '30': /^([26]\d{9})$/,
  '34': /^([6-9]\d{8})$/,
  '36': /^06([1-9]\d{7,8})$/,
  '39': /^(3\d{8,9}|0\d{5,10})$/, // the first zero of a landline is dialled from abroad too
  '45': /^([2-9]\d{7})$/,
  '47': /^([2-9]\d{7})$/,
  '48': /^([1-9]\d{8})$/,
  '51': /^(9\d{8})$/,
  '52': /^([2-9]\d{9})$/,
  '55': /^0?([1-9]{2}(?:9\d{8}|[2-5]\d{7}))$/,
  '56': /^([2-9]\d{8})$/,
  '57': /^(3\d{9}|60\d{8})$/,
  '65': /^([3689]\d{7})$/,
  '81': /^0([2-9]\d{8,9}|1[1-9]\d{7})$/, // 010 starts an international call
  '86': /^(1[3-9]\d{9})$|^0([1-9]\d{8,10})$/,
  '91': /^0?([6-9]\d{9})$|^0([1-5]\d{9})$/,
  '225': /^((?:0[157]|2[157])\d{8})$/,
  '351': /^([29]\d{8})$/,
  '420': /^([2-7]\d{8})$/,
  '852': /^([2-9]\d{7})$/,
  '853': /^([268]\d{7})$/,
};
/** Countries where 00 is followed by more digits of the prefix, such as 0011 in Australia. */
const LONGER_EXIT_PREFIX = ['55', '57', '61', '62', '65', '66', '82', '852', '886'];

/**
 * The number with + and the country code, or the input unchanged when that is not certain.
 * The unchanged input then fails validation, and the form asks for + and the country code: a
 * wrong guess would store a number that reaches somebody else, or nobody.
 */
export function internationalPhone(raw: string, countryCode: string): string {
  let text = raw.normalize('NFKC').replace(DIRECTION_MARKS, '').trim();
  if (/^00[1-9 ]/.test(text) && !LONGER_EXIT_PREFIX.includes(countryCode)) text = `+${text.slice(2).trim()}`;
  if (text.startsWith('+')) {
    const plain = text.replaceAll('/', ' ');
    return /^\+ *(39|225)/.test(plain) ? plain : plain.replace(/^(\+[\d ]{1,5})\(0\)/, '$1');
  }
  if (!/^[\d ()\-./]+$/.test(text)) return raw;
  const digits = text.replace(/\D/g, '');
  if (countryCode === '1') {
    // Eleven digits in one block can be a mobile number of another country (China: 13x...),
    // and so can ten digits written five and five (India).
    const national = digits.length === 11 ? /^1[ ().\-/]+(\d{3}\D.*)$/.exec(text)?.[1] ?? '' : text;
    if (!/^\D*(\d{3}|\d{6}|\d{10})(\D|$)/.test(national)) return raw;
    const ten = national.replace(/\D/g, '');
    return /^[2-9]\d{2}[2-9]\d{6}$/.test(ten) ? `+1${ten}` : raw;
  }
  const match = Object.hasOwn(NATIONAL, countryCode) ? NATIONAL[countryCode].exec(digits) : null;
  return match ? `+${countryCode}${match[1] ?? match[2]}` : raw;
}

/** The installation's country calling code; empty when it cannot be read, so that nothing is guessed. */
export async function defaultCountryCode(db: AppDb): Promise<string> {
  try { return (await getSmsSettings(db)).countryCode; } catch { return ''; }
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
