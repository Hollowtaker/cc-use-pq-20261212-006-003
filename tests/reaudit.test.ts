import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packPallet } from "../src/bundle/pallet.js";
import { registry } from "../src/desk/registry.js";
import { sign } from "../src/handoff/certificate.js";
import { buildQualification, parseNotices, suspensionOn } from "../src/claims/qualification.js";
import { reaudit, type ReauditReport, type ReceiptAudit, type ReceiptError } from "../src/claims/reaudit.js";
import { command } from "../src/main.js";
import { dossier, owner, serial, ticket } from "../examples/fixtures.js";

const file = (notices: unknown[]) => ({ format: "qualification-notices/1", notices });

function audited(row: ReceiptAudit | ReceiptError): ReceiptAudit {
  assert.ok("asOf" in row, "receipt should carry a full audit");
  return row;
}

function inspector(report: ReauditReport, name: string) {
  const found = report.inspectors.find(row => row.inspector === name);
  assert.ok(found, "inspector should be listed");
  return found;
}

function setup(extra: Buffer[] = []) {
  const d = dossier();
  const reg = registry([...d.full, ...extra]);
  const receipt = sign(reg, owner, serial, ticket, 22)!;
  return { d, reg, receipt };
}

function secondTicket(d: ReturnType<typeof dossier>) {
  return packPallet(40, 2, [
    { ...d.stock, serial: "DRIVE-12", day: 23 },
    { ...d.change, serial: d.stock.serial, replacement: "DRIVE-12", ticket: "RETURN-9", day: 24 },
    { ...d.check, serial: d.stock.serial, ticket: "RETURN-9", day: 25 },
    { ...d.bill, serial: d.stock.serial, ticket: "RETURN-9", day: 26, invoice: "INVOICE-7", cents: 3000 },
    { ...d.closed, serial: d.stock.serial, ticket: "RETURN-9", day: 27 },
  ]);
}

test("a late suspension keeps the old receipt valid as judged then but flags review now", () => {
  const { reg, receipt } = setup();
  const report = reaudit(reg, file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 45 },
  ]), [receipt], 50);
  assert.equal(report.events, 7);
  assert.equal(report.eventBudget, 6000);
  const row = audited(report.receipts[0]);
  assert.equal(row.review, true);
  assert.equal(row.asOf.knowledge, 22);
  assert.equal(row.asOf.replayed, true);
  assert.equal(row.asOf.status, "authorized");
  assert.deepEqual(row.asOf.checks, [{ inspector: "EXAM-A", day: 17, state: "qualified",
    notice: null, from: null, until: null }]);
  assert.deepEqual(row.current.checks, [{ inspector: "EXAM-A", day: 17, state: "suspended",
    notice: "MEMO-1", from: 10, until: null }]);
  assert.ok(row.reasons.some(text => text.includes("falls inside suspension MEMO-1")));
  assert.deepEqual(report.totals, { receipts: 1, replayed: 1, review: 1, suspendedChecks: 1 });
  const listed = inspector(report, "EXAM-A");
  assert.equal(listed.current, "suspended");
  assert.equal(listed.referenced, true);
  assert.deepEqual(listed.suspensions, [{ from: 10, until: null, notice: "MEMO-1", recorded: 45 }]);
  assert.deepEqual(listed.anomalies, []);
});

test("a suspension effective after the inspection day leaves the receipt alone", () => {
  const { reg, receipt } = setup();
  const report = reaudit(reg, file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 18, recorded: 19 },
  ]), [receipt], 50);
  const row = audited(report.receipts[0]);
  assert.equal(row.review, false);
  assert.equal(row.asOf.checks[0].state, "qualified");
  assert.equal(row.current.checks[0].state, "qualified");
  assert.deepEqual(row.reasons, []);
  assert.deepEqual(report.totals, { receipts: 1, replayed: 1, review: 0, suspendedChecks: 0 });
});

test("a suspension already known at signing shows in the as-of basis", () => {
  const { reg, receipt } = setup();
  const report = reaudit(reg, file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 20 },
  ]), [receipt], 50);
  const row = audited(report.receipts[0]);
  assert.equal(row.asOf.checks[0].state, "suspended");
  assert.equal(row.asOf.checks[0].notice, "MEMO-1");
  assert.equal(row.current.checks[0].state, "suspended");
  assert.equal(row.review, true);
});

test("a withdrawn suspension restores the boundary in both views", () => {
  const { reg, receipt } = setup();
  const report = reaudit(reg, file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 45 },
    { message: "MEMO-2", inspector: "EXAM-A", kind: "withdrawn", refers: "MEMO-1", recorded: 50 },
  ]), [receipt], 60);
  const row = audited(report.receipts[0]);
  assert.equal(row.review, false);
  assert.equal(row.asOf.checks[0].state, "qualified");
  assert.equal(row.current.checks[0].state, "qualified");
  const listed = inspector(report, "EXAM-A");
  assert.deepEqual(listed.suspensions, []);
  assert.equal(listed.current, "qualified");
});

test("duplicate and overlapping suspensions cannot invert the qualification boundary", () => {
  const qualification = buildQualification(parseNotices(file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 45 },
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 12, recorded: 46 },
    { message: "MEMO-2", inspector: "EXAM-A", kind: "suspended", effective: 20, recorded: 47 },
  ])), 100_000);
  const timeline = qualification.get("EXAM-A")!;
  assert.deepEqual(timeline.suspensions, [{ from: 10, until: null, notice: "MEMO-1", recorded: 45 }]);
  assert.deepEqual(timeline.anomalies, ["duplicate message MEMO-1 ignored",
    "suspension MEMO-2 overlaps an active suspension"]);
  assert.ok(suspensionOn(timeline, 100));
});

test("reinstatement closes the interval exactly and stray messages are anomalies", () => {
  const qualification = buildQualification(parseNotices(file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 45 },
    { message: "MEMO-2", inspector: "EXAM-A", kind: "reinstated", effective: 30, recorded: 46 },
    { message: "MEMO-3", inspector: "EXAM-A", kind: "reinstated", effective: 40, recorded: 47 },
    { message: "MEMO-4", inspector: "EXAM-A", kind: "withdrawn", refers: "MEMO-9", recorded: 48 },
    { message: "MEMO-5", inspector: "OTHER", kind: "withdrawn", refers: "MEMO-1", recorded: 49 },
  ])), 100_000);
  const timeline = qualification.get("EXAM-A")!;
  assert.deepEqual(timeline.suspensions, [{ from: 10, until: 30, notice: "MEMO-1", recorded: 45 }]);
  assert.equal(suspensionOn(timeline, 9), null);
  assert.ok(suspensionOn(timeline, 10));
  assert.ok(suspensionOn(timeline, 29));
  assert.equal(suspensionOn(timeline, 30), null);
  assert.deepEqual(timeline.anomalies, ["withdrawal MEMO-4 refers to unknown message MEMO-9",
    "reinstatement MEMO-3 has no active suspension"]);
  assert.deepEqual(qualification.get("OTHER")!.anomalies, ["withdrawal MEMO-5 names a different inspector"]);
});

test("a withdrawal recorded after the knowledge cutoff still applies at the time", () => {
  const notices = parseNotices(file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 45 },
    { message: "MEMO-2", inspector: "EXAM-A", kind: "withdrawn", refers: "MEMO-1", recorded: 50 },
  ]));
  const before = buildQualification(notices, 22);
  assert.equal(suspensionOn(before.get("EXAM-A"), 17), null);
  const between = buildQualification(notices, 48);
  assert.ok(suspensionOn(between.get("EXAM-A"), 17));
  const after = buildQualification(notices, 60);
  assert.equal(suspensionOn(after.get("EXAM-A"), 17), null);
});

test("one batch reconciles many receipts and flags only suspension-period inspections", () => {
  const d = dossier();
  const reg = registry([...d.full, secondTicket(d)]);
  const first = sign(reg, owner, serial, ticket, 22)!;
  const second = sign(reg, owner, serial, "RETURN-9", 28)!;
  assert.equal(second.authorizedCents, 3000);
  const report = reaudit(reg, file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 25, recorded: 40 },
  ]), [first, second], 50);
  assert.equal(report.totals.receipts, 2);
  assert.equal(report.totals.replayed, 2);
  assert.equal(report.totals.review, 1);
  const early = audited(report.receipts[0]);
  const late = audited(report.receipts[1]);
  assert.equal(early.ticket, ticket);
  assert.equal(early.review, false);
  assert.equal(early.asOf.replayed, true);
  assert.equal(late.ticket, "RETURN-9");
  assert.equal(late.review, true);
  assert.deepEqual(late.asOf.checks.map(check => [check.day, check.state]),
    [[17, "qualified"], [25, "qualified"]]);
  assert.deepEqual(late.current.checks[0], { inspector: "EXAM-A", day: 17, state: "qualified",
    notice: null, from: null, until: null });
  assert.deepEqual(late.current.checks[1], { inspector: "EXAM-A", day: 25, state: "suspended",
    notice: "MEMO-1", from: 25, until: null });
});

test("a receipt that no longer replays from the batch is sent to review", () => {
  const { d, receipt } = setup();
  const partial = registry([d.paperwork, d.supply]);
  const report = reaudit(partial, file([]), [receipt], 50);
  const row = audited(report.receipts[0]);
  assert.equal(row.review, true);
  assert.equal(row.asOf.replayed, false);
  assert.ok(row.reasons.includes("archived judgment does not replay from current files"));
  assert.ok(row.reasons.some(text => text.includes("absent from this batch")));
});

test("a malformed receipt is isolated while the rest of the batch completes", () => {
  const { reg, receipt } = setup();
  const report = reaudit(reg, file([]), [receipt, { garbage: true }], 50);
  assert.equal(report.totals.receipts, 2);
  assert.equal(report.totals.review, 1);
  assert.equal(audited(report.receipts[0]).review, false);
  const bad = report.receipts[1];
  assert.equal(bad.ticket, null);
  assert.equal(bad.review, true);
  assert.ok(bad.reasons[0].startsWith("receipt rejected: "));
});

test("the reconciliation budget holds at six thousand business events", () => {
  const { d, receipt } = setup();
  const full = packPallet(1, 2, Array(4000).fill(d.installed));
  const exact = packPallet(2, 2, Array(2000).fill(d.installed));
  const report = reaudit(registry([full, exact]), file([]), [receipt], 50);
  assert.equal(report.events, 6000);
  assert.equal(report.totals.receipts, 1);
  const over = packPallet(3, 2, Array(2001).fill(d.installed));
  assert.throws(() => reaudit(registry([full, over]), file([]), [receipt], 50), /reconciliation events/);
});

test("notice files are validated before any reconciliation work", () => {
  const { reg, receipt } = setup();
  assert.throws(() => reaudit(reg, { format: "other", notices: [] }, [receipt], 50), /qualification notices/);
  assert.throws(() => reaudit(reg, file([{ message: "M-1", inspector: "EXAM-A", kind: "paused",
    effective: 1, recorded: 1 }]), [receipt], 50), /unknown notice kind/);
  assert.throws(() => reaudit(reg, file([{ message: "M-1", inspector: "EXAM-A", kind: "withdrawn",
    refers: "M-0", recorded: 1, effective: 1 }]), [receipt], 50), /unknown receipt fields/);
  assert.throws(() => reaudit(reg, file([{ message: "M-1", inspector: "EXAM-A", kind: "suspended",
    effective: 0, recorded: 1 }]), [receipt], 50), /effective day/);
  assert.throws(() => reaudit(reg, file([]), [receipt], 100_001), /reconciliation day/);
  assert.throws(() => reaudit(reg, file([]), [], 50), /receipt count/);
});

test("the reaudit command reads the batch once and reconciles receipt files", async t => {
  const { d, receipt } = setup();
  const root = await mkdtemp(join(tmpdir(), "warranty-reaudit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = await Promise.all(d.full.map(async (raw, i) => {
    const path = join(root, "pallet-" + i);
    await writeFile(path, raw);
    return path;
  }));
  const notices = join(root, "notices.json");
  await writeFile(notices, JSON.stringify(file([
    { message: "MEMO-1", inspector: "EXAM-A", kind: "suspended", effective: 10, recorded: 45 },
  ])));
  const saved = join(root, "receipt.json");
  await writeFile(saved, JSON.stringify(receipt));
  const report = await command(["reaudit", "50", notices, saved, "--", ...paths]) as ReauditReport;
  assert.equal(report.totals.review, 1);
  assert.equal(audited(report.receipts[0]).asOf.replayed, true);
  await assert.rejects(command(["reaudit", "50", notices, "--", ...paths]), /RECEIPT/);
  await assert.rejects(command(["reaudit", "50", notices, saved, "--"]), /FILE/);
});
