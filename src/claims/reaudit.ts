import { int } from "../bundle/dictionary.js";
import type { Check } from "../bundle/events.js";
import type { Reading } from "../bundle/pallet.js";
import type { Registry } from "../desk/registry.js";
import { parseCertificate, sign } from "../handoff/certificate.js";
import { authorize } from "./eligibility.js";
import { buildQualification, parseNotices, suspensionOn, type Qualification } from "./qualification.js";

export const RECONCILE_EVENTS = 6000;
export const RECONCILE_RECEIPTS = 200;

interface CheckView {
  inspector: string;
  day: number;
  state: "qualified" | "suspended";
  notice: string | null;
  from: number | null;
  until: number | null;
}

export interface ReceiptError {
  position: number;
  ticket: null;
  review: true;
  reasons: string[];
}

export interface ReceiptAudit {
  position: number;
  ticket: string;
  serial: string;
  day: number;
  cents: number;
  asOf: { knowledge: number; replayed: boolean; status: string; checks: CheckView[] };
  current: { checks: CheckView[] };
  review: boolean;
  reasons: string[];
}

function view(check: Check, timeline: Map<string, Qualification>): CheckView {
  const span = suspensionOn(timeline.get(check.inspector), check.day);
  return {
    inspector: check.inspector,
    day: check.day,
    state: span ? "suspended" : "qualified",
    notice: span?.notice ?? null,
    from: span?.from ?? null,
    until: span?.until ?? null,
  };
}

export function reaudit(reg: Registry, noticesRaw: unknown, receiptsRaw: readonly unknown[], day: number) {
  int(day, 1, 100_000, "reconciliation day");
  int(receiptsRaw.length, 1, RECONCILE_RECEIPTS, "receipt count");
  const events = Array.from(reg.files.values()).reduce((sum, file) => sum + file.rows.length, 0);
  int(events, 0, RECONCILE_EVENTS, "reconciliation events");
  const notices = parseNotices(noticesRaw);
  const current = buildQualification(notices, 100_000);
  const earlier = new Map<number, Map<string, Qualification>>();
  const knowledge = (cutoff: number) => {
    let found = earlier.get(cutoff);
    if (!found) {
      found = buildQualification(notices, cutoff);
      earlier.set(cutoff, found);
    }
    return found;
  };
  const rows = new Map<string, Reading>();
  for (const [id, file] of reg.files) {
    for (const row of file.rows) {
      rows.set(id + "/" + row.source.row, row);
    }
  }
  const totals = { receipts: 0, replayed: 0, review: 0, suspendedChecks: 0 };
  const involved = new Set<string>();
  const receipts: (ReceiptAudit | ReceiptError)[] = receiptsRaw.map((raw, position) => {
    let certificate;
    try {
      certificate = parseCertificate(raw);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      totals.receipts++;
      totals.review++;
      return { position, ticket: null, review: true, reasons: ["receipt rejected: " + error.message] };
    }
    const checks: Check[] = [];
    let missing = 0;
    for (const source of certificate.evidence) {
      const row = rows.get(source.id + "/" + source.row);
      if (!row) {
        missing++;
      } else if (row.event.type === "check") {
        checks.push(row.event);
      }
    }
    checks.sort((a, b) => a.day - b.day || a.inspector.localeCompare(b.inspector, "en"));
    const asOfChecks = checks.map(check => view(check, knowledge(certificate.day)));
    const nowChecks = checks.map(check => view(check, current));
    const replay = sign(reg, certificate.account, certificate.serial, certificate.ticket, certificate.day);
    const replayed = !!replay && replay.seal === certificate.seal;
    const reasons: string[] = [];
    let status = "authorized";
    if (!replayed) {
      const decision = authorize(reg, certificate.account, certificate.serial, certificate.ticket, certificate.day);
      status = decision.status;
      reasons.push("archived judgment does not replay from current files", ...decision.reasons);
    }
    if (missing) {
      reasons.push(missing + " archived evidence rows absent from this batch");
    }
    const suspended = nowChecks.filter(check => check.state === "suspended");
    for (const check of suspended) {
      reasons.push("inspection on day " + check.day + " by " + check.inspector
        + " falls inside suspension " + check.notice);
    }
    const review = !replayed || suspended.length > 0;
    totals.receipts++;
    totals.replayed += Number(replayed);
    totals.review += Number(review);
    totals.suspendedChecks += suspended.length;
    for (const check of checks) {
      involved.add(check.inspector);
    }
    return {
      position,
      ticket: certificate.ticket,
      serial: certificate.serial,
      day: certificate.day,
      cents: certificate.authorizedCents,
      asOf: { knowledge: certificate.day, replayed, status, checks: asOfChecks },
      current: { checks: nowChecks },
      review,
      reasons,
    };
  });
  const names = new Set<string>([...current.keys(), ...involved]);
  const inspectors = Array.from(names).sort((a, b) => a.localeCompare(b, "en")).map(inspector => {
    const qualification = current.get(inspector) ?? { inspector, suspensions: [], anomalies: [] };
    return {
      inspector,
      referenced: involved.has(inspector),
      current: suspensionOn(qualification, day) ? "suspended" : "qualified",
      suspensions: qualification.suspensions,
      anomalies: qualification.anomalies,
    };
  });
  return { day, events, eventBudget: RECONCILE_EVENTS, inspectors, receipts, totals };
}

export type ReauditReport = ReturnType<typeof reaudit>;
