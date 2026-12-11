import { int, key } from "../bundle/dictionary.js";
import { eventIdentity } from "../bundle/events.js";
import { disputes, items, uniqueSources, type Registry } from "../desk/registry.js";
import { authorize } from "./eligibility.js";
import { chain, installedAt } from "./chain.js";

export function network(input: Registry, account: string, day: number, limit: number) {
  key(account);
  int(day, 1, 100_000, "day");
  int(limit, 1, 200, "report limit");
  const accounts = Array.from(input.claims.keys()).filter(x => x.startsWith(account + "/")).sort();
  const statistics = { originalUnits: 0, liveUnits: 0, contested: 0, completed: 0, awaiting: 0, totalAuthorized: 0 };
  const details = [];
  const active = new Set<string>();
  for (const tag of accounts) {
    const id = tag.slice(account.length + 1);
    const installed = installedAt(input, account, id, day);
    if (!installed) {
      continue;
    }
    statistics.originalUnits++;
    const history = chain(input, installed, day);
    active.add(history.current);
    if (history.problems.length || disputes(input, account, id).length) {
      statistics.contested++;
    }
    const steps = [];
    for (const item of history.history) {
      const review = authorize(input, account, id, item.ticket, day);
      if (review.status === "authorized") {
        statistics.completed++;
        statistics.totalAuthorized += review.amount!;
      } else {
        statistics.awaiting++;
      }
      steps.push({ ticket: item.ticket, day: item.date, replacement: item.current, status: review.status, cents: review.amount });
    }
    if (details.length < limit) {
      details.push({ serial: id, active: history.current, depot: history.currentOwner, steps,
        unavailable: history.problems.map(problem => problem.reason) });
    }
  }
  statistics.liveUnits = active.size;
  return { account, day, statistics, details, missing: statistics.originalUnits - details.length };
}

export function compareClaim(before: Registry, present: Registry, account: string, serial: string, ticket: string, day: number) {
  const a = authorize(before, account, serial, ticket, day);
  const b = authorize(present, account, serial, ticket, day);
  const id = key(account) + "/" + key(serial);
  const old = new Map((before.claims.get(id) ?? []).map(item => [eventIdentity(item.event), item]));
  const next = new Map((present.claims.get(id) ?? []).map(item => [eventIdentity(item.event), item]));
  const keys = Array.from(new Set([...old.keys(), ...next.keys()])).sort();
  const deltas = keys.flatMap(id => {
    const prior = old.get(id);
    const current = next.get(id);
    if (JSON.stringify(prior?.event) === JSON.stringify(current?.event)) {
      return [];
    }
    return [{ id, difference: !prior ? "new" : !current ? "absent" : "changed",
      older: prior?.sources ?? [], newer: current?.sources ?? [] }];
  });
  return { account, serial, ticket, day, before: { status: a.status, amount: a.amount, current: a.current },
    after: { status: b.status, amount: b.amount, current: b.current }, deltas,
    blockedBy: b.reasons.filter(reason => !a.reasons.includes(reason)),
    solved: a.reasons.filter(reason => !b.reasons.includes(reason)) };
}

export function stockAvailability(input: Registry, account: string, depot: string, day: number, limit: number) {
  key(account);
  key(depot);
  int(day, 1, 100_000, "day");
  int(limit, 1, 200, "report limit");
  const spent = new Map<string, string[]>();
  const pool = [];
  for (const tag of Array.from(input.claims.keys()).sort()) {
    if (!tag.startsWith(account + "/")) {
      continue;
    }
    const id = tag.slice(account.length + 1);
    for (const row of items(input, account, id, "swapped")) {
      if (row.event.day <= day) {
        const used = spent.get(row.event.replacement) ?? [];
        used.push(row.event.ticket);
        spent.set(row.event.replacement, used);
      }
    }
    for (const row of items(input, account, id, "stock")) {
      if (row.event.day <= day && row.event.depot === depot) {
        pool.push(row);
      }
    }
  }
  let available = 0;
  const details = [];
  for (const row of pool) {
    const used = spent.get(row.event.serial)?.sort() ?? [];
    if (!used.length) {
      available++;
    }
    if (details.length < limit) {
      details.push({ serial: row.event.serial, product: row.event.product, batch: row.event.batch,
        reserved: used, conflict: used.length > 1, material: uniqueSources(row.sources) });
    }
  }
  return { account, depot, day, available, assigned: pool.length - available, ignored: pool.length - details.length, details };
}
