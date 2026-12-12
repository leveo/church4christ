// A ZIP writer for small text files this application already holds in memory. Entries are stored,
// not compressed, so it needs no dependency. No ZIP64: the caller bounds names, count, and size.

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[index]) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

const ENCODER = new TextEncoder();
const UTF8_NAMES = 0x0800;
const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;

/** `date` is YYYY-MM-DD and becomes every entry's modification day, so equal input gives equal bytes. */
export function storedZip(files: readonly { name: string; text: string }[], date: string): Uint8Array<ArrayBuffer> {
  const [year, month, day] = date.split('-').map(Number);
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  const entries = files.map((file) => ({ name: ENCODER.encode(file.name), data: ENCODER.encode(file.text) }));
  const size = entries.reduce(
    (total, { name, data }) => total + LOCAL_HEADER + CENTRAL_HEADER + 2 * name.length + data.length,
    END_RECORD,
  );
  if (entries.length > 0xffff || size > 0xffffffff) throw new RangeError('too large for a ZIP file without ZIP64');

  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let offset = 0;
  const u16 = (value: number): void => { view.setUint16(offset, value, true); offset += 2; };
  const u32 = (value: number): void => { view.setUint32(offset, value, true); offset += 4; };
  const raw = (bytes: Uint8Array): void => { out.set(bytes, offset); offset += bytes.length; };
  /** The fields that the local and the central header share. */
  const common = (crc: number, name: Uint8Array, data: Uint8Array): void => {
    u16(20); // version needed to extract
    u16(UTF8_NAMES);
    u16(0); // stored
    u16(0); // midnight
    u16(dosDate);
    u32(crc);
    u32(data.length);
    u32(data.length);
    u16(name.length);
    u16(0); // no extra field
  };

  const written = entries.map(({ name, data }) => {
    const start = offset;
    const crc = crc32(data);
    u32(0x04034b50);
    common(crc, name, data);
    raw(name);
    raw(data);
    return { name, data, crc, start };
  });
  const directory = offset;
  for (const { name, data, crc, start } of written) {
    u32(0x02014b50);
    u16(20); // version made by
    common(crc, name, data);
    u16(0); // no comment
    u16(0); // disk
    u16(0); // internal attributes
    u32(0); // external attributes
    u32(start);
    raw(name);
  }
  const directorySize = offset - directory;
  u32(0x06054b50);
  u16(0);
  u16(0);
  u16(entries.length);
  u16(entries.length);
  u32(directorySize);
  u32(directory);
  u16(0);
  return out;
}
