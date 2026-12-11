import { int } from "../bundle/dictionary.js";
import { sha } from "../bundle/pallet.js";
import { type Registry } from "../desk/registry.js";
import { inspectRow } from "../desk/physical.js";
import { authorize } from "../claims/eligibility.js";
import { parseCertificate } from "./certificate.js";

export function proveReference(input: Registry, receipt: unknown, index: number, original: Buffer) {
  const saved = parseCertificate(receipt);
  const target = saved.evidence[int(index, 1, saved.evidence.length, "receipt ordinal") - 1];
  const expected = saved.originals.find(row => row.pallet === target.id)!;
  if (expected.digest !== sha(original)) {
    return { proved: false as const, reason: "pallet fingerprint differs" };
  }
  const current = inspectRow(original, target.row);
  if (!current.located || current.source.id !== target.id || current.source.offset !== target.offset
      || current.source.length !== target.length || current.source.sha !== target.sha) {
    return { proved: false as const, reason: "missing bytes for receipt row" };
  }
  const run = authorize(input, saved.account, saved.serial, saved.ticket, saved.day);
  const used = run.evidence.some(row => row.id === target.id && row.row === target.row && row.sha === target.sha);
  return { proved: true as const, source: current.source, event: current.event, partOfCurrentReview: used };
}

export function originChanges(input: Registry, receipt: unknown) {
  const saved = parseCertificate(receipt);
  const run = authorize(input, saved.account, saved.serial, saved.ticket, saved.day);
  const names = new Map(run.evidence.map(row => [row.id + "/" + row.row, row]));
  const previous = new Map(saved.evidence.map(row => [row.id + "/" + row.row, row]));
  const lost = [];
  const changed = [];
  let stable = 0;
  for (const [tag, row] of previous) {
    const found = names.get(tag);
    if (!found) {
      lost.push(row);
    } else if (found.sha !== row.sha || found.offset !== row.offset || found.length !== row.length) {
      changed.push({ old: row, now: found });
    } else {
      stable++;
    }
  }
  const added = Array.from(names).filter(([tag]) => !previous.has(tag)).map(([, source]) => source);
  return { ticket: saved.ticket, archivedCents: saved.authorizedCents, currentCents: run.amount,
    state: run.status, stable, lost, changed, added };
}

export function detachedProof(receipt: unknown, position: number, original: Buffer) {
  const saved = parseCertificate(receipt);
  const expected = saved.evidence[int(position, 1, saved.evidence.length, "receipt ordinal") - 1];
  const data = inspectRow(original, expected.row);
  if (!data.located || data.source.id !== expected.id || data.source.offset !== expected.offset
      || data.source.length !== expected.length || data.rawDigest !== expected.sha) {
    return { consistent: false as const, reason: "unavailable physical evidence" };
  }
  const reference = saved.originals.find(row => row.pallet === expected.id);
  if (!reference || data.palletDigest !== reference.digest) {
    return { consistent: false as const, reason: "independent original differs" };
  }
  return { consistent: true as const, evidence: expected, type: data.event.type, ticket: saved.ticket };
}
