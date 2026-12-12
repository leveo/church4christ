import { describe, expect, it } from 'vitest';
import { csvCell, reversibleCsvCell, unprotectCsvText } from '../src/lib/csv';

describe('csvCell — formula-injection neutralization', () => {
  it('prefixes a single quote on cells starting with = + - @ tab or CR', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+cmd')).toBe("'+cmd");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tvalue')).toBe("'\tvalue");
  });

  it('quotes cells containing a comma, quote, or newline (after neutralizing)', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=danger,too')).toBe('"\'=danger,too"');
  });

  it('leaves plain cells untouched and renders null/number safely', () => {
    expect(csvCell('Sarah Johnson')).toBe('Sarah Johnson');
    expect(csvCell(7)).toBe('7');
    expect(csvCell(null)).toBe('');
  });
});

describe('reversible formula protection', () => {
  it('keeps every formula neutralized and returns the original text', () => {
    for (const text of ['=1+1', '+15551234567', '-2', '@SUM(A1)', "'=x", "''+1", "'plain", "O'Neil", 'plain', '']) {
      const cell = reversibleCsvCell(text);
      expect(cell).not.toMatch(/^[=+\-@]/);
      expect(unprotectCsvText(cell)).toBe(text);
    }
    expect(reversibleCsvCell('=danger,too')).toBe(csvCell('=danger,too'));
  });

  it('leaves an unprotected phone number and an ordinary apostrophe alone', () => {
    expect(unprotectCsvText('+1 555-010-0100')).toBe('+1 555-010-0100');
    expect(unprotectCsvText("'t Hof")).toBe("'t Hof");
  });
});
