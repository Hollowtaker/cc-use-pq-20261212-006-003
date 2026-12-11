import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry } from "../src/desk/registry.js";
import { parseCertificate, sign, verify } from "../src/handoff/certificate.js";
import { inspectOriginals, prepare, unpack } from "../src/handoff/delivery.js";
import { detachedProof, originChanges, proveReference } from "../src/handoff/audit.js";
import { command, readBounded } from "../src/main.js";
import { damaged, dossier, owner, serial, ticket } from "../examples/fixtures.js";

function material() {
  const d = dossier();
  const data = registry(d.full);
  const receipt = sign(data, owner, serial, ticket, 22)!;
  const size = d.full.reduce((sum, bytes) => sum + bytes.length, 0);
  const envelope = { certificate: receipt, size, originals: d.full.map((buffer, i) =>
    ({ pallet: (i + 1) * 10, base64: buffer.toString("base64") })) };
  return { d, data, receipt, size, envelope };
}

test("certificates bind original bundles and all billing references", () => {
  const { data, d, receipt } = material();
  assert.ok(receipt);
  assert.equal(receipt.authorizedCents, 4500);
  assert.equal(receipt.day, 22);
  assert.deepEqual(receipt.originals.map(row => row.pallet), [10, 20, 30]);
  assert.deepEqual(parseCertificate(receipt), receipt);
  const rotated = registry([...d.full.toReversed(), d.audit]);
  assert.deepEqual(verify(rotated, receipt), { valid: true });
  assert.deepEqual(sign(rotated, owner, serial, ticket, 22), receipt);
  assert.equal(sign(data, owner, serial, ticket, 16), null);
});

test("altered monetary, physical and identity assertions cannot pass checksum", () => {
  const { receipt, data } = material();
  const changed = { ...receipt, authorizedCents: 4499 };
  assert.deepEqual(verify(data, changed), { valid: false, status: "certificate checksum differs" });
  const duplicated = structuredClone(receipt);
  duplicated.evidence.splice(2, 0, duplicated.evidence[1]);
  assert.throws(() => parseCertificate(duplicated), /duplicated evidence/);
  const misplaced = structuredClone(receipt);
  misplaced.evidence[0].offset = 2;
  assert.throws(() => parseCertificate(misplaced), /evidence offset/);
  const unknown = { ...receipt, section: "outside" };
  assert.throws(() => parseCertificate(unknown), /unknown receipt fields/);
  const reversed = structuredClone(receipt);
  reversed.originals.reverse();
  assert.throws(() => parseCertificate(reversed), /physical pallet/);
});

test("missing originals are distinguished from remaining unchanged row content", () => {
  const { d, receipt } = material();
  const partial = registry([d.paperwork, damaged(d.audit, 2)]);
  assert.deepEqual(verify(partial, receipt), { valid: false, status: "originals missing or changed", missing: [20, 30] });
  const view = inspectOriginals(partial, receipt);
  assert.equal(view.confirmed, 2);
  assert.deepEqual(view.results.filter(row => row.row.id === 30).map(row => row.status),
    ["pallet changed", "missing row", "pallet changed"]);
  assert.equal(view.results.filter(row => row.status === "missing pallet").length, 2);
});

test("source references can be checked without and with a current review", () => {
  const { d, receipt, data } = material();
  const one = detachedProof(receipt, 5, d.audit);
  assert.equal(one.consistent, true);
  if (one.consistent) {
    assert.equal(one.type, "check");
    assert.equal(one.evidence.id, 30);
  }
  const current = proveReference(data, receipt, 5, d.audit);
  assert.equal(current.proved, true);
  if (current.proved) {
    assert.equal(current.partOfCurrentReview, true);
    assert.equal(current.event.type, "check");
  }
  assert.deepEqual(proveReference(data, receipt, 5, d.supply), { proved: false, reason: "pallet fingerprint differs" });
  assert.throws(() => detachedProof(receipt, 0, d.audit), /receipt ordinal/);
  const changed = originChanges(registry([d.paperwork, d.supply, damaged(d.audit, 2)]), receipt);
  assert.equal(changed.currentCents, null);
  assert.deepEqual(changed.lost.map(row => [row.id, row.row]), [[30, 2]]);
  assert.equal(changed.stable, 6);
});

test("packing enforces limit and streams independently checkable original envelopes", () => {
  const { d, receipt, data, size, envelope } = material();
  const output = prepare(data, d.full.toReversed(), receipt, size);
  assert.equal(output.accepted, true);
  if (output.accepted) {
    assert.equal(output.transferred, size);
    assert.deepEqual(output.originals.map(row => row.pallet), [10, 20, 30]);
  }
  assert.deepEqual(unpack(envelope), { valid: true });
  assert.deepEqual(unpack({ ...envelope, originals: envelope.originals.toReversed() }), { valid: true });
  assert.deepEqual(prepare(data, d.full, receipt, size - 1),
    { accepted: false, reason: "transfer budget insufficient", bytes: size });
  assert.deepEqual(prepare(data, [d.paperwork, d.audit], receipt, size),
    { accepted: false, reason: "original absent from transfer cache", pallet: 20 });
});

test("transfer decode guards each dependency and rejects malformed encodings", () => {
  const { envelope } = material();
  const [one, two, three] = envelope.originals;
  const cases = [
    { originals: [one, two], status: "incomplete transfer" },
    { originals: [one, one, three], status: "duplicate or unexpected pallet" },
    { originals: [one, two, { ...three, base64: "?xx=" }], status: "invalid transport encoding" },
    { originals: [one, two, { ...three, base64: "YR==" }], status: "original does not match transfer entry" },
    { originals: [one, two, { ...three, pallet: 40 }], status: "duplicate or unexpected pallet" },
    { originals: [one, two, { ...three, base64: two.base64 }], status: "original does not match transfer entry" },
  ];
  for (const { originals, status } of cases) {
    assert.deepEqual(unpack({ ...envelope, originals }), { valid: false, status });
  }
  assert.deepEqual(unpack({ ...envelope, size: envelope.size + 1 }), { valid: false, status: "transfer size does not agree" });
  assert.deepEqual(unpack({ ...envelope, size: 0 }), { valid: false, status: "invalid transfer bytes" });
});

test("ordinary entrypoint executes receipt, dispatch, and material verification", async t => {
  const { d, receipt } = material();
  const root = await mkdtemp(join(tmpdir(), "warranty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = await Promise.all(d.full.map(async (raw, i) => {
    const path = join(root, "source-" + i);
    await writeFile(path, raw);
    return path;
  }));
  const saved = join(root, "receipt");
  assert.deepEqual(await command(["sign", owner, serial, ticket, "22", saved, ...paths]), { written: true, saved: receipt });
  assert.equal(JSON.parse(await readFile(saved, "utf-8")).seal, receipt.seal);
  assert.deepEqual(await command(["verify", saved, ...paths]), { valid: true });
  await assert.rejects(command(["sign", owner, serial, ticket, "22", saved, ...paths]), /EEXIST/);
  await assert.rejects(readBounded(root, 500), /outside evidence limits/);
  await assert.rejects(readBounded(paths[0], 1), /outside evidence limits/);
  const envelope = join(root, "handoff");
  await writeFile(envelope, JSON.stringify(await command(["delivery", saved, "1000", ...paths])));
  assert.deepEqual(await command(["receive", envelope]), { valid: true });
  await assert.rejects(command(["proof", saved, "-1", paths[2], ...paths]), /invalid numeric argument/);
});

test("a fully intact receipt still describes a real unpaid claim", () => {
  const { d, receipt } = material();
  const held = registry([d.paperwork, d.supply, damaged(d.audit, 1)]);
  assert.equal(sign(held, owner, serial, ticket, 22), null);
  assert.equal(prepare(held, d.full, receipt, 1000).accepted, false);
});
