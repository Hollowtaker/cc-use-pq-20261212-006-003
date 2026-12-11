import { int, key } from "../bundle/dictionary.js";
import { eventIdentity, type Event } from "../bundle/events.js";
import { type Registry, uniqueSources } from "./registry.js";

interface Entry {
  identity: string;
  day: number;
  event: Event;
  disputed: boolean;
  sources: ReturnType<typeof uniqueSources>;
}

export function chronology(reg: Registry, account: string, serial: string, first: number, last: number, limit: number) {
  const prefix = key(account) + "/" + key(serial);
  int(first, 1, 100_000, "first day");
  int(last, first, 100_000, "last day");
  int(limit, 1, 200, "result cap");
  const entries: Entry[] = [];
  for (const line of reg.claims.get(prefix) ?? []) {
    const day = line.event.day;
    if (day >= first && day <= last) {
      entries.push({ identity: eventIdentity(line.event), day, event: line.event, disputed: false,
        sources: uniqueSources(line.sources) });
    }
  }
  for (const [identity, options] of reg.disputes) {
    if (!identity.startsWith(prefix + "/")) {
      continue;
    }
    for (const line of options) {
      const day = line.event.day;
      if (day >= first && day <= last) {
        entries.push({ identity, day, event: line.event, disputed: true, sources: uniqueSources(line.sources) });
      }
    }
  }
  entries.sort((a, b) => a.day - b.day || a.identity.localeCompare(b.identity, "en")
    || JSON.stringify(a.event).localeCompare(JSON.stringify(b.event), "en"));
  const totals = new Map<string, number>();
  const affected = new Set<string>();
  for (const row of entries) {
    totals.set(row.event.type, (totals.get(row.event.type) ?? 0) + 1);
    if (row.disputed) {
      affected.add(row.identity);
    }
  }
  return { account, serial, first, last, count: entries.length, formats: Object.fromEntries(totals),
    disputed: affected.size, omitted: Math.max(0, entries.length - limit), entries: entries.slice(0, limit) };
}

export function depotActivity(reg: Registry, account: string, depot: string, first: number, last: number, limit: number) {
  key(account);
  key(depot);
  int(first, 1, 100_000, "first day");
  int(last, first, 100_000, "last day");
  int(limit, 1, 200, "result cap");
  const totals = { received: 0, replacements: 0, closed: 0, disputed: 0 };
  const current: Entry[] = [];
  function visit(event: Event, sources: Entry["sources"], disputed: boolean) {
    if (event.account !== account || event.day < first || event.day > last) {
      return;
    }
    const kind = event.type;
    if (kind === "stock" && event.depot === depot) {
      totals.received += Number(!disputed);
    } else if (kind === "swapped" && event.depot === depot) {
      totals.replacements += Number(!disputed);
    } else if (kind === "closed" && event.by === depot) {
      totals.closed += Number(!disputed);
    } else {
      return;
    }
    totals.disputed += Number(disputed);
    current.push({ identity: eventIdentity(event), day: event.day, event,
      sources: uniqueSources(sources), disputed });
  }
  for (const records of reg.claims.values()) {
    for (const row of records) {
      visit(row.event, row.sources, false);
    }
  }
  for (const records of reg.disputes.values()) {
    for (const row of records) {
      visit(row.event, row.sources, true);
    }
  }
  current.sort((a, b) => a.day - b.day || a.identity.localeCompare(b.identity, "en")
    || JSON.stringify(a.event).localeCompare(JSON.stringify(b.event), "en"));
  return { account, depot, first, last, totals, rows: current.slice(0, limit), omitted: Math.max(0, current.length - limit) };
}
