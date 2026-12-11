import { BUDGET, int } from "../bundle/dictionary.js";
import { readPallet, sha, type Pallet } from "../bundle/pallet.js";
import type { Registry } from "./registry.js";

export function inspectRow(file: Buffer, ordinal: number) {
  int(ordinal, 1, BUDGET.rows, "physical row");
  const pallet = readPallet(file);
  const member = pallet.rows.find(row => row.source.row === ordinal);
  if (!member) {
    return {
      located: false as const,
      pallet: pallet.number,
      ordinal,
      issues: pallet.issues.filter(row => row.row === ordinal || row.row === null),
    };
  }
  const { offset, length } = member.source;
  return {
    located: true as const,
    event: member.event,
    source: member.source,
    palletDigest: pallet.sha,
    rawDigest: sha(file.subarray(offset, offset + length)),
  };
}

function compatible(a: Pallet, b: Pallet) {
  return a.number === b.number;
}

export function comparePallets(before: Buffer, after: Buffer, limit: number) {
  int(limit, 1, 200, "comparison limit");
  const old = readPallet(before);
  const now = readPallet(after);
  if (!compatible(old, now)) {
    return { comparable: false as const, old: old.number, now: now.number };
  }
  const left = new Map(old.rows.map(row => [row.source.row, row]));
  const right = new Map(now.rows.map(row => [row.source.row, row]));
  const indexes = Array.from(new Set([...left.keys(), ...right.keys()])).sort((a, b) => a - b);
  const totals = { same: 0, changed: 0, added: 0, lost: 0 };
  const rows = [];
  for (const ordinal of indexes) {
    const original = left.get(ordinal);
    const active = right.get(ordinal);
    const category = !original ? "added" : !active ? "lost"
      : JSON.stringify(original.event) === JSON.stringify(active.event) ? "same" : "changed";
    totals[category]++;
    if (category !== "same" && rows.length < limit) {
      rows.push({
        ordinal,
        category,
        old: original?.source ?? null,
        now: active?.source ?? null,
      });
    }
  }
  const changed = totals.changed + totals.added + totals.lost;
  return {
    comparable: true as const,
    pallet: now.number,
    editions: [old.version, now.version],
    originalsEqual: old.sha === now.sha,
    totals,
    oldIssues: old.issues,
    newIssues: now.issues,
    rows,
    omitted: changed - rows.length,
  };
}

export function diagnostics(reg: Registry, limit: number) {
  int(limit, 1, 200, "diagnostic limit");
  const rows = [];
  let total = 0;
  const categories = new Map<string, number>();
  for (const issue of reg.notes) {
    const reason = issue.complaint;
    categories.set(reason, (categories.get(reason) ?? 0) + 1);
    if (rows.length < limit) {
      rows.push({ pallet: issue.pallet, row: null, reason, input: issue.input });
    }
    total++;
  }
  for (const file of reg.files.values()) {
    for (const problem of file.issues) {
      const reason = problem.reason;
      categories.set(reason, (categories.get(reason) ?? 0) + 1);
      if (rows.length < limit) {
        rows.push({ pallet: file.number, row: problem.row, reason, input: null });
      }
      total++;
    }
  }
  return { rows, total, omitted: total - rows.length, reasons: Object.fromEntries(categories) };
}
