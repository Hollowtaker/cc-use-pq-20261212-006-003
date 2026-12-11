import { bytes16, bytes32, Cursor, int, key, stringAt } from "./dictionary.js";

type Fields = {
  account: string;
  serial: string;
  day: number;
};

export interface Contract extends Fields {
  type: "contract";
  from: number;
  through: number;
  depot: string;
  ceiling: number;
}

export interface Installed extends Fields {
  type: "installed";
  batch: string;
  site: string;
  product: string;
}

export interface Swapped extends Fields {
  type: "swapped";
  depot: string;
  replacement: string;
  ticket: string;
}

export interface Check extends Fields {
  type: "check";
  ticket: string;
  inspector: string;
  result: "accepted" | "declined";
}

export interface Cost extends Fields {
  type: "cost";
  ticket: string;
  invoice: string;
  cents: number;
}

export interface Closed extends Fields {
  type: "closed";
  ticket: string;
  by: string;
}

export interface Stock extends Fields {
  type: "stock";
  depot: string;
  batch: string;
  product: string;
}

export type Event = Contract | Installed | Swapped | Check | Cost | Closed | Stock;
const categories = ["contract", "installed", "swapped", "check", "cost", "closed", "stock"] as const;

function enumByte(value: string, all: readonly string[]) {
  return Buffer.from([int(all.indexOf(value), 0, all.length - 1, "option")]);
}

export function eventNames(row: Event) {
  const names = [key(row.account), key(row.serial)];
  switch (row.type) {
    case "contract": names.push(key(row.depot)); break;
    case "installed": names.push(key(row.batch), key(row.site), key(row.product)); break;
    case "swapped": names.push(key(row.depot), key(row.replacement), key(row.ticket)); break;
    case "check": names.push(key(row.ticket), key(row.inspector)); break;
    case "cost": names.push(key(row.ticket), key(row.invoice)); break;
    case "closed": names.push(key(row.ticket), key(row.by)); break;
    case "stock": names.push(key(row.depot), key(row.batch), key(row.product)); break;
  }
  return names;
}

export function packRow(row: Event, dictionary: ReadonlyMap<string, number>) {
  const names = eventNames(row).map(x => {
    const index = dictionary.get(x);
    if (index === undefined) {
      throw new RangeError("unlisted keyword");
    }
    return bytes16(index);
  });
  const code = int(categories.indexOf(row.type) + 1, 1, categories.length, "event type");
  const initial = [Buffer.from([code]), ...names.slice(0, 2), bytes32(int(row.day, 1, 100_000, "day"))];
  let data: Buffer[] = [];
  switch (row.type) {
    case "contract": {
      const from = int(row.from, row.day, 100_000, "warranty start");
      const through = int(row.through, from, 100_000, "warranty end");
      data = [...names.slice(2), bytes32(from), bytes32(through), bytes32(int(row.ceiling, 0, 100_000_000, "contract limit"))];
      break;
    }
    case "check":
      data = [...names.slice(2), enumByte(row.result, ["accepted", "declined"])];
      break;
    case "cost":
      data = [...names.slice(2), bytes32(int(row.cents, 1, 100_000_000, "invoice cents"))];
      break;
    default:
      data = names.slice(2);
  }
  return Buffer.concat([...initial, ...data]);
}

export function unpackRow(raw: Buffer, dictionary: readonly string[]): Event {
  const cursor = new Cursor(raw);
  const type = categories[cursor.byte() - 1];
  if (!type) {
    throw new RangeError("unknown event type");
  }
  const name = () => stringAt(dictionary, cursor.uint16());
  const account = name();
  const serial = name();
  const day = int(cursor.uint32(), 1, 100_000, "day");
  const shared = { account, serial, day };
  let result: Event;
  switch (type) {
    case "contract": {
      const depot = name();
      const from = int(cursor.uint32(), day, 100_000, "warranty start");
      result = { type, ...shared, depot, from, through: int(cursor.uint32(), from, 100_000, "warranty end"),
        ceiling: int(cursor.uint32(), 0, 100_000_000, "contract limit") };
      break;
    }
    case "installed":
      result = { type, ...shared, batch: name(), site: name(), product: name() };
      break;
    case "swapped":
      result = { type, ...shared, depot: name(), replacement: name(), ticket: name() };
      break;
    case "check":
      result = { type, ...shared, ticket: name(), inspector: name(),
        result: int(cursor.byte(), 0, 1, "check result") ? "declined" : "accepted" };
      break;
    case "cost":
      result = { type, ...shared, ticket: name(), invoice: name(), cents: int(cursor.uint32(), 1, 100_000_000, "invoice cents") };
      break;
    case "closed":
      result = { type, ...shared, ticket: name(), by: name() };
      break;
    case "stock":
      result = { type, ...shared, depot: name(), batch: name(), product: name() };
      break;
  }
  cursor.closed();
  return result;
}

export function eventIdentity(row: Event) {
  const scope = row.account + "/" + row.serial + "/" + row.type;
  if (row.type === "contract") {
    return scope + "/" + row.from;
  }
  if (row.type === "stock" || row.type === "installed") {
    return scope;
  }
  if (row.type === "cost") {
    return scope + "/" + row.ticket + "/" + row.invoice;
  }
  return scope + "/" + row.ticket;
}
