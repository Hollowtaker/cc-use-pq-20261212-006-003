export const BUDGET = {
  files: 32,
  bytes: 32 * 1024 * 1024,
  file: 4 * 1024 * 1024,
  rows: 4096,
  strings: 4096,
  stringBytes: 131072,
} as const;

export function int(value: unknown, low: number, high: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high) {
    throw new RangeError("invalid " + name);
  }
  return value;
}

export function key(value: unknown) {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9-]{0,31}$/.test(value)) {
    throw new RangeError("invalid ledger identifier");
  }
  return value;
}

export function bytes32(value: number) {
  const result = Buffer.alloc(4);
  result.writeUInt32BE(int(value, 0, 0xffffffff, "unsigned value"));
  return result;
}

export function bytes16(value: number) {
  const result = Buffer.alloc(2);
  result.writeUInt16BE(int(value, 0, 65535, "unsigned value"));
  return result;
}

export class Cursor {
  at = 0;
  constructor(readonly raw: Buffer) {}

  remaining() {
    return this.raw.length - this.at;
  }

  take(n: number) {
    int(n, 0, this.remaining(), "slice length");
    const piece = this.raw.subarray(this.at, this.at + n);
    this.at += n;
    return piece;
  }

  uint16() {
    return this.take(2).readUInt16BE();
  }

  uint32() {
    return this.take(4).readUInt32BE();
  }

  byte() {
    return this.take(1)[0];
  }

  closed() {
    if (this.remaining() !== 0) {
      throw new RangeError("unexpected bytes after table");
    }
  }
}

export function packKeys(values: string[]) {
  if (values.length > BUDGET.strings) {
    throw new RangeError("too many dictionary entries");
  }
  const output = [];
  let previous = "";
  for (const value of values) {
    if (key(value) <= previous) {
      throw new RangeError("dictionary must be unique and ordered");
    }
    previous = value;
    const token = Buffer.from(value, "ascii");
    output.push(Buffer.from([token.length]), token);
  }
  const dictionary = Buffer.concat(output);
  if (dictionary.length > BUDGET.stringBytes) {
    throw new RangeError("dictionary too large");
  }
  return dictionary;
}

export function unpackKeys(raw: Buffer, expected: number) {
  int(expected, 0, BUDGET.strings, "dictionary count");
  int(raw.length, 0, BUDGET.stringBytes, "dictionary length");
  const cursor = new Cursor(raw);
  const words = [];
  let previous = "";
  for (let i = 0; i < expected; i++) {
    const value = cursor.take(cursor.byte());
    if (value.some(byte => byte > 127)) {
      throw new RangeError("keyword is not ASCII");
    }
    const id = key(value.toString("ascii"));
    if (id <= previous) {
      throw new RangeError("incorrect keyword order");
    }
    words.push(id);
    previous = id;
  }
  cursor.closed();
  return words;
}

export function stringAt(dictionary: readonly string[], index: number) {
  return dictionary[int(index, 0, dictionary.length - 1, "dictionary reference")];
}
