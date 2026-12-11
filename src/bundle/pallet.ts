import { createHash } from "node:crypto";
import { BUDGET, bytes16, bytes32, Cursor, int, packKeys, unpackKeys } from "./dictionary.js";
import { eventNames, packRow, unpackRow, type Event } from "./events.js";

const HEADER = 68;
const MAGIC = Buffer.from("WAR5");
const HASH = 32;
const ROW_BYTES = 120;

export type Source = { id: number; row: number; offset: number; length: number; sha: string };
export interface Reading {
  event: Event;
  source: Source;
}
export interface Pallet {
  number: number;
  version: 1 | 2;
  sha: string;
  rows: Reading[];
  issues: { row: number | null; offset: number; reason: string }[];
}

export function sha(value: Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function hashed(value: Buffer) {
  return Buffer.from(sha(value), "hex");
}

export function packPallet(number: number, version: 1 | 2, events: readonly Event[]) {
  int(version, 1, 2, "pallet version");
  int(number, 1, 0xffffffff, "pallet number");
  int(events.length, 0, BUDGET.rows, "row count");
  const sorted = Array.from(new Set(events.flatMap(eventNames))).sort();
  const words = packKeys(sorted);
  const dictionary = new Map(sorted.map((value, i) => [value, i]));
  const table: Buffer[] = [];
  const rows: Buffer[] = [];
  for (const [index, item] of events.entries()) {
    const data = packRow(item, dictionary);
    const header = Buffer.concat([bytes32(index + 1), bytes16(int(data.length, 1, ROW_BYTES, "record size"))]);
    const covered = version === 2 ? Buffer.concat([header, data]) : data;
    const digest = hashed(covered).subarray(0, 8);
    if (version === 1) {
      table.push(header);
      rows.push(data, digest);
    } else {
      rows.push(header, data, digest);
    }
  }
  const directory = Buffer.concat(table);
  const payload = Buffer.concat(rows);
  const signature = hashed(directory);
  const header = Buffer.concat([MAGIC, Buffer.from([version, 0]), bytes16(sorted.length), bytes32(number),
    bytes32(events.length), bytes32(words.length), bytes32(directory.length), hashed(words), 
    signature.subarray(0, 12)]);
  const bytes = Buffer.concat([header, words, directory, payload]);
  return bytes;
}

function decodeHead(raw: Buffer) {
  int(raw.length, HEADER, BUDGET.file, "pallet size");
  if (!raw.subarray(0, 4).equals(MAGIC)) {
    throw new RangeError("invalid pallet marker");
  }
  const read = new Cursor(raw);
  read.take(4);
  const version = int(read.byte(), 1, 2, "pallet version") as 1 | 2;
  if (read.byte()) {
    throw new RangeError("unsupported pallet options");
  }
  const symbols = int(read.uint16(), 0, BUDGET.strings, "dictionary count");
  const number = int(read.uint32(), 1, 0xffffffff, "pallet number");
  const rows = int(read.uint32(), 0, BUDGET.rows, "row count");
  const length = int(read.uint32(), 0, BUDGET.stringBytes, "dictionary bytes");
  const directory = read.uint32();
  const dictHash = read.take(HASH);
  const tableHash = read.take(12);
  if (directory !== (version === 1 ? rows * 6 : 0)) {
    throw new RangeError("invalid row table extent");
  }
  const dictionary = read.take(length);
  if (!hashed(dictionary).equals(dictHash)) {
    throw new RangeError("dictionary has changed");
  }
  const section = read.take(directory);
  if (!hashed(section).subarray(0, 12).equals(tableHash)) {
    throw new RangeError("row table has changed");
  }
  return { number, rows, dictionary: unpackKeys(dictionary, symbols), version, input: read, table: new Cursor(section) };
}

export function readPallet(raw: Buffer): Pallet {
  const header = decodeHead(raw);
  const { number, rows, dictionary, version, input, table } = header;
  const data: Pallet = { number, version, sha: sha(raw), rows: [], issues: [] };
  const visited = new Set<number>();
  const disputed = new Set<number>();
  for (let i = 0; i < rows; i++) {
    const line = version === 1 ? table : input;
    const from = line.at;
    const read = input.at;
    if (line.remaining() < 6) {
      data.issues.push({ row: null, offset: input.at, reason: "truncated row descriptor" });
      break;
    }
    const ordinal = line.uint32();
    const length = line.uint16();
    if (length > input.remaining() - 8 || length === 0 || length > ROW_BYTES) {
      data.issues.push({ row: ordinal, offset: read, reason: "invalid payload extent" });
      break;
    }
    const bytes = input.take(length);
    const checksum = input.take(8);
    const canonical = version === 2 ? raw.subarray(from, input.at - 8) : bytes;
    if (!hashed(canonical).subarray(0, 8).equals(checksum)) {
      data.issues.push({ row: ordinal, offset: read, reason: "row digest differs" });
      continue;
    }
    if (ordinal < 1 || ordinal > rows || visited.has(ordinal)) {
      data.issues.push({ row: ordinal, offset: read, reason: "row number absent or reused" });
      disputed.add(ordinal);
      continue;
    }
    visited.add(ordinal);
    try {
      const event = unpackRow(bytes, dictionary);
      data.rows.push({ event, source: { id: number, row: ordinal,
        offset: input.at - length - 8, length, sha: sha(bytes) } });
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      data.issues.push({ row: ordinal, offset: read, reason: error.message });
    }
  }
  if (input.remaining()) {
    data.issues.push({ row: null, offset: input.at, reason: "unassigned trailing content" });
  }
  data.rows = data.rows.filter(row => !disputed.has(row.source.row)).sort((a, b) => a.source.row - b.source.row);
  return data;
}
