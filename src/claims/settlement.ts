import { int, key } from "../bundle/dictionary.js";
import { authorize } from "./eligibility.js";
import { chain, installedAt } from "./chain.js";
import { items, uniqueSources, type Registry } from "../desk/registry.js";
import type { Source } from "../bundle/pallet.js";

interface Invoice {
  invoice: string;
  serial: string;
  ticket: string;
  day: number;
  cents: number;
  covered: boolean;
  sources: Source[];
}

export function accountInvoices(input: Registry, account: string, asOf: number, limit: number) {
  key(account);
  int(asOf, 1, 100_000, "settlement day");
  int(limit, 1, 200, "invoice result limit");
  const totals = { reported: 0, authorized: 0, duplicate: 0, contested: 0 };
  const source = new Map<string, Invoice[]>();
  for (const scope of input.claims.keys()) {
    if (!scope.startsWith(account + "/")) {
      continue;
    }
    const original = scope.slice(account.length + 1);
    const started = installedAt(input, account, original, asOf);
    if (!started) {
      continue;
    }
    const history = chain(input, started, asOf);
    for (const step of history.history) {
      const permission = authorize(input, account, original, step.ticket, asOf);
      const closure = items(input, account, step.prior, "closed")
        .find(record => record.event.ticket === step.ticket && record.event.by === step.depot
          && record.event.day >= step.date && record.event.day <= asOf);
      for (const row of items(input, account, step.prior, "cost")) {
        const { invoice, ticket, cents, day } = row.event;
        if (ticket !== step.ticket || day < step.date || day > asOf) {
          continue;
        }
        const bucket = source.get(invoice) ?? [];
        bucket.push({ invoice, serial: original, ticket, cents, day,
          covered: permission.status === "authorized" && !!closure && day <= closure.event.day,
          sources: uniqueSources([...row.sources, ...permission.evidence]) });
        source.set(invoice, bucket);
      }
    }
  }
  const rows = [];
  for (const [invoice, options] of Array.from(source).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    totals.reported += options.reduce((sum, value) => sum + value.cents, 0);
    const status = options.length > 1 ? "duplicate" : options[0].covered ? "authorized" : "contested";
    if (status === "authorized") {
      totals.authorized += options[0].cents;
    } else {
      totals[status]++;
    }
    if (rows.length < limit) {
      rows.push({ invoice, status, options });
    }
  }
  return { account, asOf, count: source.size, totals, rows, omitted: source.size - rows.length };
}

export function coverageWindows(input: Registry, account: string, serial: string, start: number, end: number, limit: number) {
  key(account);
  key(serial);
  int(start, 1, 100_000, "coverage starts");
  int(end, start, 100_000, "coverage ends");
  int(limit, 1, 200, "coverage result limit");
  const contracts = items(input, account, serial, "contract")
    .filter(row => row.event.from <= end && row.event.through >= start);
  const points = new Set([start, end + 1]);
  for (const row of contracts) {
    points.add(Math.max(start, row.event.from));
    points.add(Math.min(end + 1, row.event.through + 1));
  }
  if (points.size > 1024) {
    throw new RangeError("too many contract windows");
  }
  const ordered = Array.from(points).sort((a, b) => a - b);
  const days = { available: 0, absent: 0, overlap: 0 };
  const rows = [];
  for (let i = 1; i < ordered.length; i++) {
    const first = ordered[i - 1];
    const last = ordered[i] - 1;
    const choices = contracts.filter(row => row.event.from <= first && row.event.through >= last);
    const state = choices.length > 1 ? "overlap" : choices.length ? "available" : "absent";
    days[state] += last - first + 1;
    if (rows.length < limit) {
      rows.push({ first, last, state, depot: state === "available" ? choices[0].event.depot : null,
        ceiling: state === "available" ? choices[0].event.ceiling : null,
        sources: uniqueSources(choices.flatMap(choice => choice.sources)) });
    }
  }
  return { account, serial, coveredDays: days, total: ordered.length - 1,
    omitted: ordered.length - 1 - rows.length, rows };
}
