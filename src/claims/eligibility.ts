import { disputes, items, uniqueSources, type Located, type Registry } from "../desk/registry.js";
import { int, key } from "../bundle/dictionary.js";
import type { Source } from "../bundle/pallet.js";
import type { Contract } from "../bundle/events.js";
import { chain, installedAt, type Step } from "./chain.js";

interface Claim {
  account: string;
  serial: string;
  ticket: string;
  on: number;
  status: "unknown" | "held" | "authorized";
  amount: number | null;
  current: string | null;
  evidence: Source[];
  reasons: string[];
  step: Step | null;
}

function qualified(input: Registry, account: string, initial: string, day: number): Located<Contract>[] {
  return items(input, account, initial, "contract")
    .filter(row => row.event.from <= day && row.event.through >= day);
}

function priorByTicket(input: Registry, account: string, steps: Step[], day: number) {
  let claimed = 0;
  const references: Source[] = [];
  const invoices = new Set<string>();
  for (const step of steps) {
    const verified = items(input, account, step.prior, "check").find(row =>
      row.event.ticket === step.ticket && row.event.result === "accepted" && row.event.day >= step.date && row.event.day <= day
      && row.event.inspector !== step.depot);
    const closed = items(input, account, step.prior, "closed").find(row =>
      row.event.ticket === step.ticket && row.event.day <= day && row.event.by === step.depot
      && verified && row.event.day >= verified.event.day);
    if (!closed || !verified) {
      continue;
    }
    const rows = items(input, account, step.prior, "cost").filter(row =>
      row.event.ticket === step.ticket && row.event.day >= step.date && row.event.day <= closed.event.day);
    for (const row of rows) {
      if (invoices.has(row.event.invoice)) {
        return { claimed, references, duplicate: row.event.invoice, invoices };
      }
      invoices.add(row.event.invoice);
      claimed += row.event.cents;
      references.push(...row.sources);
    }
    references.push(...closed.sources, ...verified.sources);
  }
  return { claimed, references, duplicate: null, invoices };
}

export function authorize(input: Registry, account: string, serial: string, ticket: string, day: number): Claim {
  key(account);
  key(serial);
  key(ticket);
  int(day, 1, 100_000, "claim day");
  const report: Claim = { account, serial, ticket, on: day, status: "unknown", amount: null,
    current: null, evidence: [], reasons: [], step: null };
  const installed = installedAt(input, account, serial, day);
  if (!installed) {
    report.reasons.push("no verified installation");
    return report;
  }
  report.status = "held";
  report.evidence.push(...installed.sources);
  const lineage = chain(input, installed, day);
  report.current = lineage.current;
  report.reasons.push(...lineage.problems.map(row => row.reason));
  report.evidence.push(...lineage.problems.flatMap(row => row.rows.flatMap(item => item.sources)));
  const selections = lineage.history.filter(item => item.ticket === ticket);
  if (selections.length !== 1) {
    report.reasons.push(selections.length ? "replacement ticket reused" : "ticket does not match a valid replacement");
    report.evidence = uniqueSources(report.evidence);
    return report;
  }
  const step = selections[0];
  report.step = step;
  const sources = new Set([serial, step.prior, step.current]);
  for (const id of sources) {
    const conflict = disputes(input, account, id);
    report.reasons.push(...conflict.map(row => "contested event " + row.id));
    report.evidence.push(...conflict.flatMap(row => row.sources));
  }
  const periods = qualified(input, account, serial, step.date);
  if (periods.length !== 1 || periods[0].event.depot !== step.depot) {
    report.reasons.push("no unambiguous coverage for replacement depot");
  }
  const window = periods[0];
  for (const deployment of lineage.history) {
    if (deployment.date <= step.date) {
      report.evidence.push(...deployment.references.flatMap(row => row.sources));
    }
  }
  const inspected = items(input, account, step.prior, "check")
    .find(row => row.event.ticket === ticket && row.event.day >= step.date && row.event.day <= day);
  if (!inspected || inspected.event.result !== "accepted" || inspected.event.inspector === step.depot) {
    report.reasons.push("independent inspection missing or declined");
  }
  const locked = items(input, account, step.prior, "closed").find(row =>
    row.event.ticket === ticket && row.event.day >= step.date && row.event.day <= day && row.event.by === step.depot);
  if (!locked || !inspected || locked.event.day < inspected.event.day) {
    report.reasons.push("closure missing after inspection");
  }
  const invoices = items(input, account, step.prior, "cost").filter(row =>
    row.event.ticket === ticket && row.event.day >= step.date && row.event.day <= (locked?.event.day ?? day));
  const total = invoices.reduce((sum, row) => sum + row.event.cents, 0);
  const known = priorByTicket(input, account, lineage.history.slice(0, lineage.history.indexOf(step)), step.date);
  if (!invoices.length || !window || total + known.claimed > window.event.ceiling) {
    report.reasons.push("invoice closure exceeds remaining warranty or has no evidence");
  }
  if (known.duplicate || invoices.some(row => known.invoices.has(row.event.invoice))) {
    report.reasons.push("invoice number is already paid within the replacement chain");
  }
  report.evidence = uniqueSources([...report.evidence, ...periods.flatMap(row => row.sources), ...known.references,
    ...invoices.flatMap(row => row.sources), ...(inspected?.sources ?? []), ...(locked?.sources ?? [])]);
  if (!report.reasons.length) {
    report.status = "authorized";
    report.amount = total;
  }
  return report;
}
