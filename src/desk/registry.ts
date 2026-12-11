import { BUDGET, key } from "../bundle/dictionary.js";
import { eventIdentity, type Event } from "../bundle/events.js";
import { readPallet, sha, type Pallet, type Reading, type Source } from "../bundle/pallet.js";

export type Located<T extends Event = Event> = { event: T; sources: Source[] };
export type Notice = { input: number; pallet: number | null; complaint: string };

export interface Registry {
  files: Map<number, Pallet>;
  duplicates: Map<number, number>;
  claims: Map<string, Located[]>;
  disputes: Map<string, Located[]>;
  notes: Notice[];
}

export const sourceOrder = (a: Source, b: Source) => a.id - b.id || a.row - b.row;

export function uniqueSources(sources: Source[]) {
  return Array.from(new Map(sources.map(ref => [ref.id + "/" + ref.row, ref])).values()).sort(sourceOrder);
}

function route(row: Event) {
  return key(row.account) + "/" + key(row.serial);
}

function collect(staging: Map<string, Located[]>, datum: Reading) {
  const group = eventIdentity(datum.event);
  const accepted = staging.get(group) ?? [];
  const canonical = JSON.stringify(datum.event);
  const earlier = accepted.find(record => JSON.stringify(record.event) === canonical);
  if (earlier) {
    earlier.sources.push(datum.source);
  } else {
    accepted.push({ event: datum.event, sources: [datum.source] });
  }
  staging.set(group, accepted);
}

export function registry(input: readonly Buffer[]): Registry {
  if (input.length > BUDGET.files || input.reduce((total, file) => total + file.length, 0) > BUDGET.bytes) {
    throw new RangeError("inbound byte budget exceeded");
  }
  const result: Registry = { files: new Map(), duplicates: new Map(), claims: new Map(), disputes: new Map(), notes: [] };
  const candidates = new Map<number, { input: number; pallet: Pallet }[]>();
  const previouslyRead = new Map<string, Pallet>();
  for (const [at, file] of input.entries()) {
    try {
      const fingerprint = sha(file);
      const item = previouslyRead.get(fingerprint) ?? readPallet(file);
      previouslyRead.set(fingerprint, item);
      const found = candidates.get(item.number) ?? [];
      found.push({ input: at, pallet: item });
      candidates.set(item.number, found);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      result.notes.push({ input: at, pallet: null, complaint: error.message });
    }
  }
  const staging = new Map<string, Located[]>();
  let entries = 0;
  for (const [id, variants] of Array.from(candidates).sort(([a], [b]) => a - b)) {
    const first = variants[0].pallet;
    if (variants.some(row => row.pallet.sha !== first.sha)) {
      for (const other of variants) {
        result.notes.push({ input: other.input, pallet: id, complaint: "two different pallets share a number" });
      }
      continue;
    }
    result.files.set(id, first);
    result.duplicates.set(id, variants.length - 1);
    entries += first.rows.length;
    if (entries > 36_000) {
      throw new RangeError("inbound event budget exceeded");
    }
    for (const data of first.rows) {
      collect(staging, data);
    }
  }
  for (const [identity, admitted] of staging) {
    if (admitted.length !== 1) {
      result.disputes.set(identity, admitted);
      continue;
    }
    const scope = route(admitted[0].event);
    const found = result.claims.get(scope) ?? [];
    found.push(admitted[0]);
    result.claims.set(scope, found);
  }
  for (const events of result.claims.values()) {
    events.sort((a, b) => a.event.day - b.event.day || eventIdentity(a.event).localeCompare(eventIdentity(b.event), "en"));
  }
  result.notes.sort((a, b) => a.input - b.input);
  return result;
}

export function items<T extends Event["type"]>(input: Registry, account: string, serial: string, type: T) {
  const matches = input.claims.get(key(account) + "/" + key(serial)) ?? [];
  return matches.filter((row): row is Located<Extract<Event, { type: T }>> => row.event.type === type);
}

export function disputes(input: Registry, account: string, serial: string) {
  const prefix = key(account) + "/" + key(serial) + "/";
  return Array.from(input.disputes).filter(([id]) => id.startsWith(prefix)).map(([id, records]) => ({
    id, sources: uniqueSources(records.flatMap(row => row.sources)),
  }));
}

export function inventory(input: Registry) {
  const files = Array.from(input.files.values()).map(row => ({
    number: row.number, version: row.version,
    rows: row.rows.length, copies: input.duplicates.get(row.number)!,
    problems: row.issues, sha: row.sha,
  }));
  return { files, notes: input.notes, contested: Array.from(input.disputes.keys()).sort() };
}
