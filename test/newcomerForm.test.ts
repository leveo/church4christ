import { describe, expect, it } from 'vitest';
import { internationalPhone, newcomerCardId, newcomerFieldMessages } from '../src/lib/newcomerForm';
import { normalizeNewcomerPhone, type ValidatedNewcomerIntake } from '../src/lib/newcomerValidation';

const stored = (raw: string, code: string) => {
  const result = normalizeNewcomerPhone(internationalPhone(raw, code));
  return result.ok ? result.value : null;
};

describe('phone numbers as people write them', () => {
  it.each([
    ['(202) 555-0147', '1', '+12025550147'],
    ['202.555.0147', '1', '+12025550147'],
    ['1-202-555-0147', '1', '+12025550147'],
    ['1 (202) 555-0147', '1', '+12025550147'],
    ['+1 202 555 0147', '49', '+12025550147'],
    ['\u202a+1 202 555 0147\u202c', '1', '+12025550147'],
    ['0151 23456789', '49', '+4915123456789'],
    ['030/1234567', '49', '+49301234567'],
    ['0049 151 23456789', '49', '+4915123456789'],
    ['+49 (0)151 23456789', '1', '+4915123456789'],
    ['138 0013 8000', '86', '+8613800138000'],
    ['１３８００１３８０００', '86', '+8613800138000'],
    ['06 1234 5678', '39', '+390612345678'],
    ['8123 4567', '65', '+6581234567'],
    ['202-555-0147', '1', '+12025550147'],
    ['0912 345 678', '886', '+886912345678'],
    ['06 20 123 4567', '36', '+36201234567'],
    ['07 07 12 34 56', '225', '+2250707123456'],
    ['8 912 345 67 89', '7', '+79123456789'],
    ['98765 43210', '91', '+919876543210'],
    ['098765 43210', '91', '+919876543210'],
    ['0 11 91234 5678', '55', '+5511912345678'],
    ['010 1234 5678', '86', '+861012345678'],
    ['010-1234-5678', '82', '+821012345678'],
    ['+39 (0)6 1234 5678', '1', '+390612345678'],
    ['0049 (0)151 23456789', '49', '+4915123456789'],
  ])('%s with country code %s', (raw, code, expected) => {
    expect(stored(raw, code)).toBe(expected);
  });

  // A wrong guess would reach a stranger, so the form asks for + and the country code.
  it.each([
    ['555-0147', '1'], ['13923456789', '1'], ['139 2345 6789', '1'], ['138 0013 8000', '1'], ['0151 23456789', '1'],
    ['8613800138000', '86'], ['call me', '1'], ['202 555 0147 ext 5', '1'], ['12', '49'],
    ['6581234567', '65'], ['4791234567', '47'], ['4591234567', '45'], ['6281234567890', '62'], ['(202) 555-0147', '49'],
    ['(202) 555-0147', '44'], ['123456', '49'], ['98765 43210', '1'], ['0011 49 151 23456789', '61'], ['010 49 151 23456789', '81'],
    ['0151 23456789', ''], ['0151 23456789', '999'], ['0151 23456789', 'constructor'],
  ])('%s with country code %s is not guessed', (raw, code) => {
    expect(stored(raw, code)).toBeNull();
  });
});

describe('newcomer form messages', () => {
  it('puts each problem next to its field and leaves other problems to the notice', () => {
    expect(newcomerFieldMessages([
      { code: 'newcomer_name_required', field: 'name' }, { code: 'newcomer_contact_required', field: 'input' },
      { code: 'newcomer_phone_invalid', field: 'phone' }, { code: 'newcomer_answer_required', field: 'answers', fieldId: 9 },
      { code: 'newcomer_consent_required', field: 'contactConsent' },
    ])).toEqual({
      name: 'errors.required', email: 'newcomers.contactHelp', phone: 'newcomers.errPhone', answer_9: 'errors.required',
      contact_consent: 'errors.required',
    });
    expect(newcomerFieldMessages([{ code: 'newcomer_definition_invalid', field: 'input' }])).toEqual({});
  });
});

describe('card id', () => {
  const card: ValidatedNewcomerIntake = {
    name: 'Robin', email: 'robin@example.test', phone: null, locale: 'en', visitDate: '2032-01-04', serviceTypeId: null, contactConsent: true, answers: [],
  };
  const token = '0b9f1c52-7a1e-4c55-9d0e-3f2a1b4c5d6e';
  it('is the same for the same page and content, and new for anything else', async () => {
    const id = await newcomerCardId('a-made-up-secret', 1, token, card);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await newcomerCardId('a-made-up-secret', 1, token, { ...card })).toBe(id);
    expect(await newcomerCardId('a-made-up-secret', 2, token, card)).not.toBe(id);
    expect(await newcomerCardId('a-made-up-secret', 1, token, { ...card, name: 'Rob' })).not.toBe(id);
    expect(await newcomerCardId('a-made-up-secret', 1, token.replace('0b', '0c'), card)).not.toBe(id);
    expect(await newcomerCardId('a-made-up-secret', 1, 'other', card)).not.toBe(await newcomerCardId('a-made-up-secret', 1, 'other', card));
  });
});
