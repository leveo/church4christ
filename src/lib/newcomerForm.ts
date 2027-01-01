// Shared by the public newcomer form and the form that staff fill in: phone numbers as
// people write them, the message next to each field, and one card for a repeated submit.
import type { AppDb } from './appDb';
import { keyedHash } from './newcomerHttp';
import type { NewcomerValidationIssue, ValidatedNewcomerIntake } from './newcomerValidation';
import { getSmsSettings } from './smsSettings';

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Direction marks that phones add when a number is copied from the contact list. */
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Numbers as people write them at home, for each country calling code. The groups follow the code, and a
 * leading 0 (06 in Hungary, 8 in Russia) outside them is only dialled inside the country. Lengths are the
 * real ones, so a missing digit or the prefix of another country is asked about. A number of another
 * country can still have the form of a national one; the page therefore names the code that is added.
 */
const NATIONAL: Record<string, RegExp> = {
  '7': /^8([3489]\d{9})$|^(9\d{9})$/,
  '20': /^0(1[0125]\d{8}|[2-9]\d{7,8})$/,
  '27': /^0([1-8]\d{8})$/,
  '30': /^([26]\d{9})$/,
  '31': /^0([1-9]\d{8})$/,
  '32': /^0(4\d{8}|[1-9]\d{7})$/,
  '33': /^0([1-9]\d{8})$/,
  '34': /^([6-9]\d{8})$/,
  '36': /^06([1-9]\d{7,8})$/,
  '39': /^(3(?!90)\d{8,9}|0\d{5,10})$/, // the first zero of a landline is dialled from abroad too
  '40': /^0([237]\d{8})$/,
  '41': /^0([1-9]\d{8})$/,
  '43': /^0([1-9]\d{6,11})$/,
  '44': /^0(1\d{8,9}|[235789]\d{9})$/,
  '45': /^([2-9]\d{7})$/,
  '46': /^0([1-9]\d{6,8})$/,
  '47': /^([2-9]\d{7})$/,
  '48': /^([1-9]\d{8})$/,
  '49': /^0(1[5-7]\d{8,9}|[2-9]\d{6,10})$/,
  '51': /^(9\d{8})$/,
  '52': /^([2-9]\d{9})$/,
  '55': /^0?([1-9]{2}(?:9\d{8}|[2-5]\d{7}))$/,
  '56': /^([2-9]\d{8})$/,
  '57': /^(3\d{9}|60\d{8})$/,
  '58': /^0([24]\d{9})$/,
  '60': /^0(1\d{8,9}|[3-9]\d{7,8})$/,
  '61': /^0([23478]\d{8})$/,
  '62': /^0(8\d{8,11}|[2-79]\d{7,10})$/,
  '63': /^0(9\d{9}|2\d{8}|[3-8]\d{8})$/,
  '64': /^0(2\d{7,9}|[34679]\d{7})$/,
  '65': /^([3689]\d{7})$/,
  '66': /^0([689]\d{8}|[2-7]\d{7})$/,
  '81': /^0([789]0\d{8}|[2-9][1-9]\d{7}|1[1-9]\d{7})$/, // 010 starts an international call
  '82': /^0(10\d{8}|2\d{7,8}|[3-6]\d{8,9})$/,
  '84': /^0([35789]\d{8}|2\d{9})$/,
  '86': /^(1[3-9]\d{9})$|^0(10\d{8}|2\d{9}|[3-9]\d{9,10})$/,
  '90': /^0([2-5]\d{9})$/,
  '91': /^0?([6-9]\d{9})$|^0([1-5]\d{9})$/,
  '92': /^0(3\d{9}|[24-9]\d{8,9})$/,
  '94': /^0([1-9]\d{8})$/,
  '212': /^0([5-7]\d{8})$/,
  '213': /^0([5-7]\d{8}|[2-4]\d{7})$/,
  '225': /^((?:0[157]|2[157])\d{8})$/,
  '233': /^0([2-5]\d{8})$/,
  '234': /^0([789]\d{9})$/,
  '251': /^0([1-9]\d{8})$/,
  '254': /^0([17]\d{8})$/,
  '255': /^0([267]\d{8})$/,
  '256': /^0([2347]\d{8})$/,
  '263': /^0(7\d{8})$/,
  '351': /^([29]\d{8})$/,
  '353': /^0(8\d{8}|1\d{7})$/,
  '358': /^0([45]\d{6,9})$/,
  '380': /^0([3-9]\d{8})$/,
  '420': /^([2-7]\d{8})$/,
  '421': /^0([2-59]\d{8})$/,
  '593': /^0(9\d{8})$/,
  '595': /^0(9\d{8})$/,
  '852': /^([2-9]\d{7})$/,
  '853': /^([268]\d{7})$/,
  '880': /^0(1\d{9})$/,
  '886': /^0(9\d{8}|[2-8]\d{7,8})$/,
  '962': /^0(7\d{8})$/,
  '966': /^0([15]\d{8})$/,
  '971': /^0(5\d{8})$/,
  '972': /^0([57]\d{8}|[23489]\d{7})$/,
  '977': /^0?(9\d{9})$/,
};
/** Countries that dial 00 for an international call. Elsewhere 00 can be the start of another prefix (0011, 009). */
const EXIT_00 = new Set([
  '1', '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49', '51', '52', '58',
  '60', '63', '64', '84', '86', '90', '91', '92', '94', '212', '213', '225', '233', '251', '263', '351', '353', '358', '380', '420',
  '421', '593', '853', '880', '962', '966', '971', '972', '977',
]);
const NANP = /^[2-9]\d{2}[2-9]\d{6}$/;
const THREE_THREE_FOUR = /^\D*\d{3}\D+\d{3}\D+\d{4}$/;

/** A number that already names its country, without a 0 that is only dialled at home; '' when it is not certain. */
function withoutHomeZero(text: string): string {
  const digits = text.replace(/\D/g, '');
  const code = [1, 2, 3].map((length) => digits.slice(0, length)).find((start) => Object.hasOwn(NATIONAL, start));
  if (!code) return text.replace('(0)', '');
  if (digits[code.length] !== '0') return text;
  const match = NATIONAL[code].exec(digits.slice(code.length));
  return match ? `+${code}${match[1] ?? match[2]}` : '';
}

/**
 * The number with + and the country code, or text without + when that is not certain. Such text
 * fails validation, and the form asks for + and the country code: a wrong guess would store a
 * number that reaches somebody else, or nobody.
 */
export function internationalPhone(raw: string, countryCode: string): string {
  const text = raw.normalize('NFKC').replace(DIRECTION_MARKS, '').trim();
  const notCertain = text.replaceAll('+', '') || raw;
  if (!/^\+?[\d ()\-./]+$/.test(text)) return notCertain;
  const digits = text.replace(/\D/g, '');
  // In a complete number, what follows a slash can be an extension or a second number.
  if (text.includes('/') && /^\D*00|^\+/.test(text)) return notCertain;
  if (text.startsWith('+')) {
    if (digits.startsWith('1') && digits.length !== 11) return notCertain;
    return withoutHomeZero(text) || notCertain;
  }
  if (digits.startsWith('00')) {
    if (!EXIT_00.has(countryCode) || !/^\D*00/.test(text)) return notCertain;
    const abroad = digits.slice(2);
    // 0011 and 001 are prefixes of other countries, so +1 has to be a complete number.
    if (abroad.startsWith('0') || (abroad.startsWith('1') && !NANP.test(abroad.slice(1)))) return notCertain;
    return withoutHomeZero(`+${abroad}`) || notCertain;
  }
  if (countryCode === '1') {
    // Eleven digits in one block can be a mobile number of another country (China: 13x...),
    // and so can ten digits written five and five (India).
    const national = digits.length === 11 ? /^1[ ().\-/]+(\d{3}\D.*)$/.exec(text)?.[1] ?? '' : text;
    if (!/^\D*(\d{3}|\d{6}|\d{10})(\D|$)/.test(national)) return notCertain;
    const ten = national.replace(/\D/g, '');
    return NANP.test(ten) ? `+1${ten}` : notCertain;
  }
  // Three, three and four digits is how North America writes a number, and here it would also fit a national one.
  if (['39', '52', '55', '57', '91'].includes(countryCode) && !digits.startsWith('0') && THREE_THREE_FOUR.test(text)) return notCertain;
  const match = Object.hasOwn(NATIONAL, countryCode) ? NATIONAL[countryCode].exec(digits) : null;
  return match ? `+${countryCode}${match[1] ?? match[2]}` : notCertain;
}

/**
 * The country calling code that is added to a national number. Empty when it cannot be read, or when the
 * site does not know how numbers are written there, so that the form names a code only when it adds one.
 */
export async function defaultCountryCode(db: AppDb): Promise<string> {
  try {
    const { countryCode } = await getSmsSettings(db);
    return countryCode === '1' || Object.hasOwn(NATIONAL, countryCode) ? countryCode : '';
  } catch { return ''; }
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
