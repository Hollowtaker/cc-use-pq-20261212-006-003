import type { Contract, Installed, Stock, Check, Cost, Closed, Swapped } from "../src/bundle/events.js";
import { packPallet, readPallet } from "../src/bundle/pallet.js";

export const owner = "ACCOUNT-A";
export const serial = "DRIVE-10";
export const ticket = "RETURN-8";
export const depot = "STORE-A";

export function dossier() {
  const shared = { account: owner, serial, day: 5 };
  const contract: Contract = { type: "contract", ...shared, from: 5, through: 60, depot, ceiling: 8000 };
  const installed: Installed = { type: "installed", ...shared, batch: "LOT-5", site: "SITE-A", product: "COUPLER" };
  const stock: Stock = { type: "stock", ...shared, serial: "DRIVE-11", day: 10, depot, batch: "LOT-6", product: "COUPLER" };
  const change: Swapped = { type: "swapped", ...shared, day: 15, depot, replacement: stock.serial, ticket };
  const check: Check = { type: "check", ...shared, day: 17, ticket, inspector: "EXAM-A", result: "accepted" };
  const bill: Cost = { type: "cost", ...shared, day: 18, ticket, invoice: "INVOICE-6", cents: 4500 };
  const closed: Closed = { type: "closed", ...shared, day: 20, ticket, by: depot };
  const paperwork = packPallet(10, 1, [contract, installed]);
  const supply = packPallet(20, 2, [stock, change]);
  const audit = packPallet(30, 2, [check, bill, closed]);
  const full = [paperwork, supply, audit];
  return { contract, installed, stock, change, check, bill, closed, paperwork, supply, audit, full };
}

export function damaged(raw: Buffer, ordinal: number) {
  const row = readPallet(raw).rows.find(item => item.source.row === ordinal);
  if (!row) {
    throw Error("fixture row does not exist");
  }
  const out = Buffer.from(raw);
  out[row.source.offset] ^= 64;
  return out;
}
