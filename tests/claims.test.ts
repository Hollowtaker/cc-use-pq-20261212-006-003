import assert from "node:assert/strict";
import test from "node:test";
import { packPallet } from "../src/bundle/pallet.js";
import { registry } from "../src/desk/registry.js";
import { chronology, depotActivity } from "../src/desk/chronology.js";
import { authorize } from "../src/claims/eligibility.js";
import { compareClaim, network, stockAvailability } from "../src/claims/overview.js";
import { accountInvoices, coverageWindows } from "../src/claims/settlement.js";
import { damaged, depot, dossier, owner, serial, ticket } from "../examples/fixtures.js";

const claim = (files: Buffer[], day = 22) => authorize(registry(files), owner, serial, ticket, day);

test("successful reimbursement uses all required duties", () => {
  const d = dossier();
  const result = claim(d.full);
  assert.equal(result.status, "authorized");
  assert.equal(result.current, d.stock.serial);
  assert.equal(result.amount, 4500);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.evidence.map(row => [row.id, row.row]), [[10, 1], [10, 2], [20, 1], [20, 2], [30, 1], [30, 2], [30, 3]]);
  assert.deepEqual(claim(d.full.toReversed()), result);
});

test("day queries distinguish no setup, no replacement and a still-pending review", () => {
  const { full } = dossier();
  const noInstall = claim(full, 4);
  assert.equal(noInstall.status, "unknown");
  assert.deepEqual(noInstall.reasons, ["no verified installation"]);
  const before = claim(full, 14);
  assert.equal(before.current, serial);
  assert.equal(before.status, "held");
  assert.deepEqual(before.reasons, ["ticket does not match a valid replacement"]);
  const run = claim(full, 17);
  assert.ok(run.reasons.includes("closure missing after inspection"));
  assert.ok(run.reasons.includes("invoice closure exceeds remaining warranty or has no evidence"));
  assert.equal(run.amount, null);
});

test("missing inventory, depot mismatch and different hardware are held", () => {
  const { paperwork, audit, stock, change } = dossier();
  const noStock = packPallet(20, 2, [change]);
  const absent = claim([paperwork, noStock, audit]);
  assert.ok(absent.reasons.includes("replacement stock unavailable"));
  assert.equal(absent.current, serial);
  for (const next of [{ ...stock, depot: "OTHER" }, { ...stock, product: "VALVE" }, { ...stock, day: 16 }]) {
    const found = claim([paperwork, packPallet(20, 2, [next, change]), audit]);
    assert.ok(found.reasons.includes("invalid replacement stock or event date"));
    assert.equal(found.amount, null);
  }
});

test("concurrent or repeated claims on the same stock block the affected chain", () => {
  const d = dossier();
  const duplicate = packPallet(40, 1, [{ ...d.change, serial: "OTHER", ticket: "OTHER-RETURN" }]);
  const found = claim([...d.full, duplicate]);
  assert.ok(found.reasons.includes("replacement already claimed"));
  assert.equal(found.current, serial);
  const same = packPallet(41, 1, [{ ...d.change }]);
  const accepted = claim([...d.full, same]);
  assert.equal(accepted.status, "authorized");
  assert.equal(accepted.evidence.filter(row => row.id === 41).length, 1);
});

test("an independent approved inspection must precede closure and stay in window", () => {
  const d = dossier();
  const variants = [
    { check: { ...d.check, inspector: depot }, reason: "independent inspection missing or declined" },
    { check: { ...d.check, result: "declined" as const }, reason: "independent inspection missing or declined" },
    { check: { ...d.check, day: 21 }, reason: "closure missing after inspection" },
    { check: { ...d.check, day: 14 }, reason: "independent inspection missing or declined" },
  ];
  for (const { check, reason } of variants) {
    const current = packPallet(30, 2, [check, d.bill, d.closed]);
    const result = claim([d.paperwork, d.supply, current]);
    assert.equal(result.status, "held");
    assert.ok(result.reasons.includes(reason));
  }
});

test("active coverage and ceiling apply to actual recorded cost", () => {
  const d = dossier();
  const max = packPallet(10, 1, [{ ...d.contract, ceiling: 4500 }, d.installed]);
  assert.equal(claim([max, d.supply, d.audit]).amount, 4500);
  const tight = packPallet(10, 1, [{ ...d.contract, ceiling: 4499 }, d.installed]);
  assert.ok(claim([tight, d.supply, d.audit]).reasons.includes("invoice closure exceeds remaining warranty or has no evidence"));
  const expired = packPallet(10, 1, [{ ...d.contract, through: 14 }, d.installed]);
  assert.ok(claim([expired, d.supply, d.audit]).reasons.includes("no unambiguous coverage for replacement depot"));
  const overlap = packPallet(41, 1, [{ ...d.contract, from: 12, through: 35 }]);
  assert.ok(claim([...d.full, overlap]).reasons.includes("no unambiguous coverage for replacement depot"));
});

test("account boundaries prevent the stock of a parallel company from being interchangeable", () => {
  const d = dossier();
  const absent = packPallet(20, 2, [{ ...d.stock, account: "SISTER" }, d.change]);
  const result = claim([d.paperwork, absent, d.audit]);
  assert.equal(result.status, "held");
  assert.ok(result.reasons.includes("replacement stock unavailable"));
  const report = stockAvailability(registry([d.paperwork, absent, d.audit]), "SISTER", depot, 22, 20);
  assert.equal(report.available, 1);
  assert.equal(report.assigned, 0);
});

test("the amount cannot exceed the ceiling across independently closed tickets", () => {
  const d = dossier();
  const nextSerial = "DRIVE-12";
  const nextTicket = "RETURN-9";
  const next = packPallet(40, 2, [
    { ...d.stock, serial: nextSerial, day: 23 },
    { ...d.change, serial: d.stock.serial, replacement: nextSerial, ticket: nextTicket, day: 24 },
    { ...d.check, serial: d.stock.serial, ticket: nextTicket, day: 25 },
    { ...d.bill, serial: d.stock.serial, ticket: nextTicket, day: 26, invoice: "INVOICE-7", cents: 3600 },
    { ...d.closed, serial: d.stock.serial, ticket: nextTicket, day: 27 },
  ]);
  const archive = registry([...d.full, next]);
  const previous = authorize(archive, owner, serial, ticket, 28);
  assert.equal(previous.amount, 4500);
  const declined = authorize(archive, owner, serial, nextTicket, 28);
  assert.equal(declined.current, nextSerial);
  assert.equal(declined.amount, null);
  assert.ok(declined.reasons.includes("invoice closure exceeds remaining warranty or has no evidence"));
  assert.deepEqual(accountInvoices(archive, owner, 28, 2).totals,
    { reported: 8100, authorized: 4500, duplicate: 0, contested: 1 });
});

test("current registry preserves conflicting records and prior report differences", () => {
  const d = dossier();
  const before = registry(d.full);
  const conflict = packPallet(40, 2, [{ ...d.bill, cents: 4501 }]);
  const after = registry([...d.full, conflict]);
  const compared = compareClaim(before, after, owner, serial, ticket, 22);
  assert.equal(compared.before.status, "authorized");
  assert.equal(compared.after.status, "held");
  assert.ok(compared.blockedBy.some(row => row.includes("contested event")));
  const history = chronology(after, owner, serial, 14, 22, 3);
  assert.equal(history.count, 5);
  assert.equal(history.formats.cost, 2);
  assert.equal(history.disputed, 1);
  assert.equal(history.omitted, 2);
  assert.equal(history.entries[0].event.type, "swapped");
});

test("inventory accepts filtered reporting while keeping full totals", () => {
  const d = dossier();
  const input = registry(d.full);
  assert.deepEqual(network(input, owner, 22, 1).statistics,
    { originalUnits: 1, liveUnits: 1, contested: 0, completed: 1, awaiting: 0, totalAuthorized: 4500 });
  const activity = depotActivity(input, owner, depot, 1, 22, 1);
  assert.deepEqual(activity.totals, { received: 1, replacements: 1, closed: 1, disputed: 0 });
  assert.equal(activity.omitted, 2);
  assert.equal(activity.rows[0].event.type, "stock");
  const stock = stockAvailability(input, owner, depot, 22, 1);
  assert.equal(stock.assigned, 1);
  assert.equal(stock.available, 0);
  assert.deepEqual(stock.details[0].reserved, [ticket]);
  const intervals = coverageWindows(input, owner, serial, 1, 65, 2);
  assert.deepEqual(intervals.coveredDays, { available: 56, absent: 9, overlap: 0 });
  assert.equal(intervals.omitted, 1);
  assert.equal(intervals.rows[1].ceiling, 8000);
});

test("one serial cannot reserve a previous serial and create a cycle", () => {
  const d = dossier();
  const material = packPallet(40, 2, [
    { ...d.stock, serial, day: 22 },
    { ...d.change, serial: d.stock.serial, day: 23, replacement: serial, ticket: "RETURN-9" },
  ]);
  const result = claim([...d.full, material], 24);
  assert.ok(result.reasons.includes("replacement cycle"));
  assert.equal(result.current, d.stock.serial);
  assert.equal(result.status, "held");
  assert.ok(result.evidence.some(row => row.id === 40));
});

test("replica costs and late invoices do not count merely because amounts are in range", () => {
  const d = dossier();
  const duplicate = packPallet(42, 2, [d.bill]);
  const late = packPallet(41, 2, [{ ...d.bill, invoice: "INVOICE-8", day: 21, cents: 2000 }]);
  const result = claim([...d.full, duplicate, late]);
  assert.equal(result.amount, d.bill.cents);
  assert.equal(result.status, "authorized");
  assert.ok(result.evidence.some(row => row.id === 42));
  assert.ok(!result.evidence.some(row => row.id === 41));
  const ledger = accountInvoices(registry([...d.full, duplicate, late]), owner, 22, 4);
  assert.equal(ledger.count, 2);
  assert.deepEqual(ledger.rows.map(row => [row.invoice, row.status]), [["INVOICE-6", "authorized"], ["INVOICE-8", "contested"]]);
  assert.deepEqual(ledger.totals, { reported: 6500, authorized: 4500, duplicate: 0, contested: 1 });
});

test("warehouse activity observes transaction order and whole-report limits", () => {
  const d = dossier();
  const alternate = packPallet(44, 2, [{ ...d.closed, day: 21 }]);
  const archive = registry([...d.full, alternate]);
  const selected = depotActivity(archive, owner, depot, 15, 21, 2);
  assert.deepEqual(selected.totals, { received: 0, replacements: 1, closed: 0, disputed: 2 });
  assert.equal(selected.rows[0].day, 15);
  assert.equal(selected.rows[1].disputed, true);
  assert.equal(selected.omitted, 1);
  assert.throws(() => depotActivity(archive, owner, depot, 21, 15, 10), /last day/);
  assert.throws(() => chronology(archive, owner, serial, 1, 30, 201), /result cap/);
});
