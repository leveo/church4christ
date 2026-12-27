import { describe, expect, it } from 'vitest';
import {
  amountToCents, budgetYearOf, csvFile, parseBudgetCsv, parseExpenseForm, planApprovals, requestNumber, type ApprovalRule,
} from '../src/lib/expenseModel';
import { sniffReceipt } from '../src/lib/expenseFiles';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('amountToCents', () => {
  it.each([
    ['12', 1200], ['12.5', 1250], ['$1,234.56', 123456], ['USD 40', 4000], ['€ 40', 4000], ['45,50', 4550], ['1.234,56', 123456], ['0', 0],
  ])('reads %s', (text, cents) => expect(amountToCents(text)).toBe(cents));
  it.each(['', '-5', '1.234', '1,23,456', 'abc', '1e5', '12.345', '1000000.01', '99999999999999999'])('refuses %s', (text) => expect(amountToCents(text)).toBeNull());
});

describe('budget year', () => {
  it('is the calendar year, or the year a fiscal year ends in', () => {
    expect(budgetYearOf('2026-12-31', 1)).toBe(2026);
    expect(budgetYearOf('2026-06-30', 7)).toBe(2026);
    expect(budgetYearOf('2026-07-01', 7)).toBe(2027);
  });
  it('numbers requests within a year', () => {
    expect(requestNumber({ number_year: 2027, number_seq: 7 })).toBe('2027-0007');
    expect(requestNumber({ number_year: null, number_seq: null })).toBe('');
  });
});

describe('planApprovals', () => {
  const rule = (personId: number, level = 1, min = 0, areaCode = '', lineCode = ''): ApprovalRule => ({ personId, level, minAmountCents: min, areaCode, lineCode });
  const youth = { lineCode: '100', areaCode: 'Y' };
  const music = { lineCode: '200', areaCode: 'M' };
  const plan = (over: Partial<Parameters<typeof planApprovals>[0]>) =>
    planApprovals({ parts: [youth], rules: [], signatures: [], requesterId: 9, totalCents: 1000, ...over });

  it('asks the narrowest rule: line, then area, then everything', () => {
    const rules = [rule(1), rule(2, 1, 0, 'Y'), rule(3, 1, 0, 'Y', '100')];
    expect(plan({ rules })).toEqual({ state: 'pending', level: 1, asks: [{ lineCode: '100', level: 1, personIds: [3] }], missing: [] });
    expect(plan({ rules: rules.slice(0, 2) })).toMatchObject({ asks: [{ personIds: [2] }] });
    expect(plan({ rules, parts: [music] })).toMatchObject({ asks: [{ personIds: [1] }] });
  });

  it('never asks the requester, and falls back to a wider rule', () => {
    expect(plan({ rules: [rule(9, 1, 0, 'Y'), rule(1)] })).toMatchObject({ state: 'pending', asks: [{ personIds: [1] }] });
    expect(plan({ rules: [rule(9, 1, 0, 'Y')] })).toMatchObject({ state: 'unrouted', missing: ['100'], asks: [] });
  });

  it('adds a level from an amount on, decided on the total of the request', () => {
    const rules = [rule(1, 1), rule(2, 2, 500_000)];
    const signatures = [{ lineCode: '100', level: 1, personId: 1 }];
    expect(plan({ rules, signatures, totalCents: 499_999 })).toEqual({ state: 'approved' });
    expect(plan({ rules, signatures, totalCents: 500_000 })).toMatchObject({ state: 'pending', level: 2, asks: [{ personIds: [2] }] });
  });

  it('wants a different person for each level of a code', () => {
    const rules = [rule(1, 1), rule(1, 2), rule(2, 2)];
    const signatures = [{ lineCode: '100', level: 1, personId: 1 }];
    expect(plan({ rules, signatures })).toMatchObject({ level: 2, asks: [{ personIds: [2] }] });
    expect(plan({ rules: rules.slice(0, 2), signatures })).toMatchObject({ state: 'unrouted', level: 2, missing: ['100'] });
  });

  it('asks each code its own approvers and finishes when all have signed', () => {
    const rules = [rule(1, 1, 0, 'Y'), rule(2, 1, 0, 'M')];
    const parts = [youth, music];
    expect(plan({ parts, rules })).toMatchObject({ asks: [{ lineCode: '100', personIds: [1] }, { lineCode: '200', personIds: [2] }] });
    const one = [{ lineCode: '100', level: 1, personId: 1 }];
    expect(plan({ parts, rules, signatures: one })).toMatchObject({ asks: [{ lineCode: '200' }] });
    expect(plan({ parts, rules, signatures: [...one, { lineCode: '200', level: 1, personId: 2 }] })).toEqual({ state: 'approved' });
  });

  it('is never approved by the lack of rules', () => {
    expect(plan({})).toEqual({ state: 'unrouted', level: 1, asks: [], missing: ['100'] });
    expect(plan({ signatures: [{ lineCode: '100', level: 1, personId: 4 }] })).toEqual({ state: 'approved' });
  });
});

describe('parseBudgetCsv', () => {
  it('reads our own columns and the names other files use', () => {
    const own = parseBudgetCsv(bytes('\uFEFFarea_code,area_name,line_code,line_name,amount\r\nY,Youth,100,Snacks,"1,200.50"\r\n,,,,\r\nY,Youth,101,Camp,\r\n'));
    expect(own).toEqual({ ok: true, lines: [
      { areaCode: 'Y', areaName: 'Youth', code: '100', name: 'Snacks', amountCents: 120050 },
      { areaCode: 'Y', areaName: 'Youth', code: '101', name: 'Camp', amountCents: 0 },
    ] });
    expect(parseBudgetCsv(bytes('Department,Account Number,Account Name,Notes,Budget\nYouth,100,Snacks,x,$50\n')))
      .toEqual({ ok: true, lines: [{ areaCode: 'Youth', areaName: 'Youth', code: '100', name: 'Snacks', amountCents: 5000 }] });
  });
  it('names the row and the reason of every problem', () => {
    const result = parseBudgetCsv(bytes('area_name,line_code,line_name,amount\nYouth,100,Snacks,5\nYouth,100,Again,5\nYouth,,Nameless,5\nYouth,102,Bad,-3\n'));
    expect(result).toEqual({ ok: false, problems: [
      { row: 3, key: 'expenses.import.duplicate' }, { row: 4, key: 'expenses.import.missing' }, { row: 5, key: 'errors.amountInvalid' },
    ] });
    expect(parseBudgetCsv(bytes('a,b\n1,2\n'))).toEqual({ ok: false, problems: [{ row: 1, key: 'expenses.import.columns' }] });
    expect(parseBudgetCsv(new Uint8Array([0xff, 0xfe, 0x41]))).toEqual({ ok: false, problems: [{ row: null, key: 'expenses.import.encoding' }] });
    expect(parseBudgetCsv(bytes('area_name,line_code,line_name,amount\n'))).toEqual({ ok: false, problems: [{ row: null, key: 'expenses.import.empty' }] });
  });
  it('reads back what csvFile protected', () => {
    const file = csvFile([['area_name', 'line_code', 'line_name', 'amount'], ['=Youth', '1', '-Camp', '5.00']]);
    expect(file).toContain("'=Youth");
    expect(parseBudgetCsv(bytes(file))).toMatchObject({ ok: true, lines: [{ areaName: '=Youth', name: '-Camp' }] });
    expect(csvFile([['-12.50', '=1']])).toBe("\uFEFF-12.50,'=1\r\n");
  });
});

describe('parseExpenseForm', () => {
  const form = (over: Record<string, string> = {}, rows: string[][] = [['2027-01-05', 'Snacks', '12.50', '100'], ['', '', '', '']]) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ kind: 'reimbursement', purpose: 'Retreat', payee_name: 'Ada Example', payment_method: 'check', budget_year: '2027', ...over })) fd.set(k, v);
    for (const [d, t, a, c] of rows) { fd.append('item_date', d); fd.append('item_description', t); fd.append('item_amount', a); fd.append('item_code', c); }
    return fd;
  };
  const opts = { today: '2027-01-10', codes: new Set(['100']), years: [2027] };

  it('keeps filled rows and skips blank ones', () => {
    expect(parseExpenseForm(form(), opts)).toMatchObject({ ok: true, data: { paymentMethod: 'check', cardLast4: '', items: [{ amountCents: 1250, lineCode: '100' }] } });
  });
  it('wants the last four digits for a church card and nothing longer', () => {
    expect(parseExpenseForm(form({ kind: 'card' }), opts)).toMatchObject({ ok: false, errors: { card_last4: 'expenses.err.last4' } });
    expect(parseExpenseForm(form({ kind: 'card', card_last4: '4242424242424242' }), opts)).toMatchObject({ ok: false });
    expect(parseExpenseForm(form({ kind: 'card', card_last4: '4242' }), opts)).toMatchObject({ ok: true, data: { paymentMethod: 'card', cardLast4: '4242' } });
  });
  it('points at the row that is wrong', () => {
    const rows = [['2027-02-01', 'Later', '5', ''], ['2027-01-01', 'Free', '0', ''], ['2027-01-01', 'Wrong code', '5', '999'], ['2027-01-01', '', '5', '']];
    expect(parseExpenseForm(form({}, rows), opts)).toEqual({ ok: false, errors: {
      'item.0': 'expenses.err.futureDate', 'item.1': 'errors.amountInvalid', 'item.2': 'expenses.err.code', 'item.3': 'errors.required',
    } });
    expect(parseExpenseForm(form({ purpose: '', budget_year: '2020', payment_method: 'card' }, []), opts)).toEqual({ ok: false, errors: {
      purpose: 'errors.required', budget_year: 'errors.invalidOption', payment_method: 'errors.invalidOption', items: 'expenses.err.noItems',
    } });
  });
});

describe('sniffReceipt', () => {
  it('goes by content, not by name', () => {
    expect(sniffReceipt(bytes('%PDF-1.7 xxxx'))).toBe('application/pdf');
    expect(sniffReceipt(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffReceipt(bytes('RIFFxxxxWEBPVP8 '))).toBe('image/webp');
    expect(sniffReceipt(bytes('<svg onload=x>'))).toBeNull();
    expect(sniffReceipt(bytes('<html>'))).toBeNull();
  });
});
