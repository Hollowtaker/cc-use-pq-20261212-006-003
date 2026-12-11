import { items, type Located, type Registry } from "../desk/registry.js";
import type { Installed, Swapped } from "../bundle/events.js";

export type Step = { prior: string; current: string; date: number; ticket: string; depot: string; references: Located[] };

export function installedAt(input: Registry, account: string, serial: string, before: number) {
  const install = items(input, account, serial, "installed")[0];
  if (!install || install.event.day > before) {
    return null;
  }
  return install;
}

export function chain(input: Registry, unit: Located<Installed>, day: number) {
  const { serial, account, product } = unit.event;
  let current = serial;
  let previousDate = unit.event.day;
  let currentOwner = unit.event.site;
  const seen = new Set([current]);
  const history: Step[] = [];
  const problems: { serial: string; ticket: string | null; reason: string; rows: Located[] }[] = [];
  const foreign = new Map<string, Located<Swapped>[]>();
  for (const [tag, records] of input.claims) {
    if (!tag.startsWith(account + "/")) {
      continue;
    }
    for (const row of records) {
      if (row.event.type !== "swapped" || row.event.day > day) {
        continue;
      }
      const next = foreign.get(row.event.replacement) ?? [];
      next.push(row as Located<Swapped>);
      foreign.set(row.event.replacement, next);
    }
  }
  for (let depth = 0; depth < 256; depth++) {
    const changes = items(input, account, current, "swapped").filter(row => row.event.day <= day);
    if (!changes.length) {
      return { origin: serial, current, currentOwner, history, problems };
    }
    const first = changes[0];
    const change = first.event;
    if (changes.length > 1) {
      problems.push({ serial: current, ticket: null, reason: "competing replacements", rows: changes });
      return { origin: serial, current, currentOwner, history, problems };
    }
    const available = items(input, account, change.replacement, "stock")[0];
    const elsewhere = foreign.get(change.replacement) ?? [];
    const reused = elsewhere.some(row => row.event.serial !== current);
    if (!available || available.event.day > change.day || available.event.product !== product
        || available.event.depot !== change.depot || change.day < previousDate || reused || seen.has(change.replacement)) {
      const reason = seen.has(change.replacement) ? "replacement cycle"
        : reused ? "replacement already claimed"
        : !available ? "replacement stock unavailable" : "invalid replacement stock or event date";
      problems.push({ serial: current, ticket: change.ticket, reason, rows: [...(available ? [available] : []), ...elsewhere] });
      return { origin: serial, current, currentOwner, history, problems };
    }
    history.push({ prior: current, current: change.replacement, date: change.day,
      ticket: change.ticket, depot: change.depot, references: [first, available] });
    seen.add(change.replacement);
    current = change.replacement;
    previousDate = change.day;
    currentOwner = change.depot;
  }
  throw new RangeError("replacement chain length exceeded");
}
