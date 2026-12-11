import assert from "node:assert/strict";
import test from "node:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { BUDGET, bytes16, bytes32, Cursor, packKeys, unpackKeys } from "../src/bundle/dictionary.js";
import { eventIdentity, eventNames, packRow, unpackRow } from "../src/bundle/events.js";
import { packPallet, readPallet, sha } from "../src/bundle/pallet.js";
import { comparePallets, diagnostics, inspectRow } from "../src/desk/physical.js";
import { inventory, registry } from "../src/desk/registry.js";
import { damaged, dossier, owner, serial } from "../examples/fixtures.js";

test("numeric fields and dictionary offsets use big-endian bytes", () => {
  const sample = Buffer.concat([bytes32(0xdeadbeef), bytes16(0x1122), Buffer.from([4, 9])]);
  assert.deepEqual(sample, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 4, 9]));
  const cursor = new Cursor(sample);
  assert.equal(cursor.uint32(), 0xdeadbeef);
  assert.equal(cursor.uint16(), 0x1122);
  assert.equal(cursor.remaining(), 2);
  assert.equal(cursor.byte(), 4);
  assert.throws(() => cursor.closed(), /unexpected bytes/);
  assert.equal(cursor.byte(), 9);
  cursor.closed();
  assert.throws(() => cursor.byte(), /slice length/);
  assert.throws(() => bytes16(-1), /invalid unsigned/);
  assert.throws(() => bytes32(0x100000000), /invalid unsigned/);
});

test("dictionary lengths and strict lexical order are independent constraints", () => {
  const values = ["A", "A-1", "B", "Z-NINE"];
  const bytes = packKeys(values);
  assert.deepEqual(unpackKeys(bytes, values.length), values);
  assert.throws(() => unpackKeys(bytes, values.length - 1), /unexpected bytes/);
  assert.throws(() => unpackKeys(bytes, values.length + 1), /slice length/);
  assert.throws(() => packKeys(["B", "A"]), /ordered/);
  assert.throws(() => packKeys(["A", "A"]), /unique/);
  assert.throws(() => packKeys(["雪"]), /identifier/);
  assert.throws(() => unpackKeys(Buffer.from([1, 255]), 1), /not ASCII/);
  assert.deepEqual(unpackKeys(packKeys([]), 0), []);
  assert.throws(() => unpackKeys(Buffer.alloc(BUDGET.stringBytes + 1), 0), /dictionary length/);
});

test("every event is decoded without consulting JSON or external source data", () => {
  const d = dossier();
  const values = [d.contract, d.installed, d.stock, d.change, d.check, d.bill, d.closed];
  const valuesByName = Array.from(new Set(values.flatMap(eventNames))).sort();
  const symbol = new Map(valuesByName.map((word, id) => [word, id]));
  for (const event of values) {
    const raw = packRow(event, symbol);
    const decoded = unpackRow(raw, valuesByName);
    assert.deepEqual(decoded, event);
    assert.match(eventIdentity(decoded), new RegExp("^" + owner + "/"));
    assert.throws(() => unpackRow(Buffer.concat([raw, Buffer.from([0])]), valuesByName), /unexpected bytes/);
    assert.throws(() => unpackRow(raw.subarray(0, 2), valuesByName), /slice length/);
    assert.throws(() => packRow(event, new Map()), /unlisted keyword/);
  }
});

test("both layout editions preserve semantics and produce different physical positions", () => {
  const d = dossier();
  const rows = [d.contract, d.installed, d.change];
  const one = readPallet(packPallet(3, 1, rows));
  const two = readPallet(packPallet(3, 2, rows));
  assert.equal(one.version, 1);
  assert.equal(two.version, 2);
  assert.deepEqual(one.rows.map(row => row.event), rows);
  assert.deepEqual(two.rows.map(row => row.event), rows);
  assert.notEqual(one.sha, two.sha);
  assert.notEqual(one.rows[0].source.offset, two.rows[0].source.offset);
  assert.equal(one.rows[0].source.sha, two.rows[0].source.sha);
  assert.deepEqual(one.issues, []);
  assert.deepEqual(two.issues, []);
});

test("unsupported options or corrupt dictionary cannot be used to read isolated events", () => {
  const { paperwork } = dossier();
  const edits: Array<[(file: Buffer) => void, RegExp]> = [
    [x => x.write("NONE", 0), /marker/],
    [x => x.writeUInt8(0, 4), /version/],
    [x => x.writeUInt8(2, 5), /options/],
    [x => x.writeUInt32BE(0, 8), /pallet number/],
    [x => x.writeUInt32BE(BUDGET.rows + 1, 12), /row count/],
    [x => x.writeUInt32BE(1, 20), /extent/],
    [x => { x[68] ^= 1; }, /dictionary has changed/],
  ];
  for (const [mutate, reason] of edits) {
    const file = Buffer.from(paperwork);
    mutate(file);
    assert.throws(() => readPallet(file), reason);
  }
});

test("an invalid payload is isolated while subsequent rows remain visible", () => {
  const { audit } = dossier();
  for (const ordinal of [1, 2, 3]) {
    const corrupted = readPallet(damaged(audit, ordinal));
    assert.deepEqual(corrupted.rows.map(row => row.source.row), [1, 2, 3].filter(n => n !== ordinal));
    assert.equal(corrupted.issues.length, 1);
    assert.equal(corrupted.issues[0].row, ordinal);
    assert.equal(corrupted.issues[0].reason, "row digest differs");
  }
  const truncated = readPallet(audit.subarray(0, audit.length - 2));
  assert.deepEqual(truncated.rows.map(row => row.source.row), [1, 2]);
  assert.equal(truncated.issues[0].reason, "invalid payload extent");
});

test("dictionary ordering failure is detected after a consistent header hash", () => {
  const { supply } = dossier();
  const bytes = Buffer.from(supply);
  const dictEnd = 68 + bytes.readUInt32BE(16);
  bytes[69] = 0xf0;
  createHash("sha256").update(bytes.subarray(68, dictEnd)).digest().copy(bytes, 24);
  assert.throws(() => readPallet(bytes), /not ASCII/);
});

test("duplicate ordinal in valid physical rows removes both rivals", () => {
  const { audit } = dossier();
  const data = Buffer.from(audit);
  const second = readPallet(audit).rows[1].source;
  data.writeUInt32BE(1, second.offset - 6);
  createHash("sha256").update(data.subarray(second.offset - 6, second.offset + second.length))
    .digest().copy(data, second.offset + second.length, 0, 8);
  const parsed = readPallet(data);
  assert.deepEqual(parsed.rows.map(row => row.source.row), [3]);
  assert.equal(parsed.issues[0].reason, "row number absent or reused");
});

test("untrusted copies and per-file diagnostics retain exact physical shape", () => {
  const { supply, audit } = dossier();
  const complete = inspectRow(audit, 2);
  assert.equal(complete.located, true);
  if (complete.located) {
    assert.equal(complete.rawDigest, complete.source.sha);
    assert.equal(complete.palletDigest, sha(audit));
  }
  const missing = inspectRow(damaged(audit, 2), 2);
  assert.equal(missing.located, false);
  const delta = comparePallets(audit, damaged(audit, 2), 1);
  assert.equal(delta.comparable, true);
  if (delta.comparable) {
    assert.equal(delta.totals.lost, 1);
    assert.equal(delta.totals.same, 2);
    assert.equal(delta.rows[0].ordinal, 2);
  }
  assert.deepEqual(comparePallets(supply, audit, 5), { comparable: false, old: 20, now: 30 });
});

test("inbound accounting deduplicates exact pallets without picking competing originals", () => {
  const { full, audit, supply } = dossier();
  const initial = registry([audit, ...full, Buffer.from(supply)]);
  assert.deepEqual(inventory(initial).files.map(x => [x.number, x.copies]), [[10, 0], [20, 1], [30, 1]]);
  assert.equal(initial.claims.get(owner + "/" + serial)?.length, 6);
  const bad = registry([...full, damaged(audit, 1), Buffer.alloc(1)]);
  assert.deepEqual([...bad.files.keys()], [10, 20]);
  assert.equal(bad.notes.length, 3);
  const summary = diagnostics(bad, 1);
  assert.equal(summary.total, 3);
  assert.equal(summary.omitted, 2);
  assert.equal(summary.reasons["two different pallets share a number"], 2);
});

test("empty packs and maximum whole-request file counts have separate contracts", () => {
  const empty = packPallet(3, 2, []);
  assert.equal(empty.length, 68);
  assert.deepEqual(readPallet(empty).rows, []);
  const { contract } = dossier();
  assert.throws(() => packPallet(3, 2, Array(4097).fill(contract)), /row count/);
  assert.throws(() => registry(Array(33).fill(empty)), /byte budget/);
  assert.deepEqual([...registry(Array(32).fill(empty)).files.keys()], [3]);
  assert.equal(registry(Array(32).fill(empty)).duplicates.get(3), 31);
});

test("trailing material cannot pass as an extra row in either layout", () => {
  const d = dossier();
  for (const version of [1, 2] as const) {
    const expected = packPallet(15, version, [d.installed]);
    const out = readPallet(Buffer.concat([expected, Buffer.alloc(20, 90)]));
    assert.equal(out.rows.length, 1);
    assert.deepEqual(out.rows[0].event, d.installed);
    assert.deepEqual(out.issues, [{ row: null, offset: expected.length, reason: "unassigned trailing content" }]);
  }
});

test("invalid row values are rejected even when the wire numbers could hold them", () => {
  const d = dossier();
  assert.throws(() => packPallet(15, 2, [{ ...d.bill, cents: 0 }]), /invoice cents/);
  assert.throws(() => packPallet(15, 2, [{ ...d.contract, from: 65, through: 64 }]), /warranty end/);
  assert.throws(() => packPallet(15, 2, [{ ...d.contract, from: 3 }]), /warranty start/);
  assert.throws(() => packPallet(15, 2, [{ ...d.stock, day: 0 }]), /day/);
  assert.throws(() => packPallet(15, 2, [{ ...d.change, depot: "lowercase" }]), /identifier/);
  assert.throws(() => packPallet(15, 2, [{ ...d.check, result: "pending" as never }]), /option/);
  assert.throws(() => packPallet(15, 4 as never, []), /version/);
});
