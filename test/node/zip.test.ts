import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { storedZip } from '../../src/lib/zip';

/** A small independent reader: walks the central directory and checks it against the local headers. */
function readZip(bytes: Uint8Array): { name: string; text: string; date: number }[] {
  const buffer = Buffer.from(bytes);
  const end = buffer.length - 22;
  expect(buffer.readUInt32LE(end)).toBe(0x06054b50);
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  expect(at + buffer.readUInt32LE(end + 12)).toBe(end);
  const files = [];
  for (let index = 0; index < count; index += 1) {
    expect(buffer.readUInt32LE(at)).toBe(0x02014b50);
    const local = buffer.readUInt32LE(at + 42);
    const nameLength = buffer.readUInt16LE(at + 28);
    const size = buffer.readUInt32LE(at + 24);
    expect(buffer.readUInt32LE(local)).toBe(0x04034b50);
    // Version needed through extra length: the same 26 bytes in both headers.
    expect(buffer.subarray(local + 4, local + 30)).toEqual(buffer.subarray(at + 6, at + 32));
    const name = buffer.subarray(at + 46, at + 46 + nameLength);
    expect(buffer.subarray(local + 30, local + 30 + nameLength)).toEqual(name);
    const data = buffer.subarray(local + 30 + nameLength, local + 30 + nameLength + size);
    expect(buffer.readUInt32LE(at + 16)).toBe(crc32(data));
    files.push({ name: name.toString('utf8'), text: data.toString('utf8'), date: buffer.readUInt16LE(at + 14) });
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
  return files;
}

describe('storedZip', () => {
  it('writes files another reader gets back unchanged, with the given day', () => {
    const files = [
      { name: 'part-1.csv', text: 'display_name\r\n"示例, Sample"\r\n' },
      { name: '第2部分.csv', text: '' },
      { name: 'part-3.csv', text: 'x'.repeat(70_000) },
    ];
    const date = ((2026 - 1980) << 9) | (12 << 5) | 9;
    expect(readZip(storedZip(files, '2026-12-09'))).toEqual(files.map((file) => ({ ...file, date })));
  });

  it('gives the same bytes for the same input, and an empty archive for no files', () => {
    const files = [{ name: 'a.csv', text: 'a' }];
    expect(storedZip(files, '2026-12-09')).toEqual(storedZip(files, '2026-12-09'));
    expect(readZip(storedZip([], '2026-12-09'))).toEqual([]);
  });
});
