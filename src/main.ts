import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { BUDGET, int, key } from "./bundle/dictionary.js";
import { registry, inventory } from "./desk/registry.js";
import { authorize } from "./claims/eligibility.js";
import { compareClaim, network, stockAvailability } from "./claims/overview.js";
import { inspectOriginals, prepare, unpack } from "./handoff/delivery.js";
import { comparePallets, diagnostics, inspectRow } from "./desk/physical.js";
import { accountInvoices, coverageWindows } from "./claims/settlement.js";
import { detachedProof, originChanges, proveReference } from "./handoff/audit.js";
import { chronology, depotActivity } from "./desk/chronology.js";
import { reaudit } from "./claims/reaudit.js";
import { sign, verify } from "./handoff/certificate.js";

export async function readBounded(path: string, cap: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = await file.stat({ bigint: true });
    if (!st.isFile() || st.size > BigInt(cap)) {
      throw new RangeError("file outside evidence limits");
    }
    const result = Buffer.alloc(Number(st.size));
    for (let index = 0; index < result.length;) {
      const { bytesRead } = await file.read(result, index, result.length - index, index);
      if (!bytesRead) {
        throw new RangeError("unexpected end while reading evidence");
      }
      index += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (after.size !== st.size || after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs) {
      throw new RangeError("file changed during evidence capture");
    }
    return result;
  } finally {
    await file.close();
  }
}

async function materials(paths: string[]) {
  if (!paths.length || paths.length > BUDGET.files) {
    throw new RangeError("read one through 32 pallets");
  }
  const raw = [];
  let space: number = BUDGET.bytes;
  for (const path of paths) {
    const bytes = await readBounded(path, Math.min(space, BUDGET.file));
    raw.push(bytes);
    space -= bytes.length;
  }
  return { raw, reg: registry(raw) };
}

function positive(text: string, maximum: number) {
  if (!/^[1-9][0-9]{0,8}$/.test(text)) {
    throw new RangeError("invalid numeric argument");
  }
  return int(Number(text), 1, maximum, "number");
}

function scene(args: string[]) {
  return [key(args[0]), key(args[1]), key(args[2]), positive(args[3], 100_000)] as const;
}

function required(raw?: string) {
  if (!raw) {
    throw new RangeError("file path is required");
  }
  return raw;
}

async function json(path: string, cap = 12 * 1024 * 1024) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(path, cap))) as unknown;
}

const HELP = [
  "inventory FILE...",
  "chronology OWNER SERIAL FIRST LAST LIMIT FILE...",
  "activity OWNER DEPOT FIRST LAST LIMIT FILE...",
  "diagnostics LIMIT FILE...",
  "find ROW PALLET",
  "compare-files BEFORE AFTER LIMIT",
  "invoices OWNER DAY LIMIT FILE...",
  "coverage OWNER SERIAL FIRST LAST LIMIT FILE...",
  "proof RECEIPT INDEX ORIGINAL FILE...",
  "detached RECEIPT INDEX ORIGINAL",
  "changes RECEIPT FILE...",
  "reaudit DAY NOTICES RECEIPT... -- FILE...",
  "claim OWNER SERIAL TICKET DAY FILE...",
  "review OWNER DAY LIMIT FILE...",
  "stock OWNER DEPOT DAY LIMIT FILE...",
  "compare OWNER SERIAL TICKET DAY BEFORE... -- AFTER...",
  "sign OWNER SERIAL TICKET DAY RECEIPT FILE...",
  "verify RECEIPT FILE...",
  "inspect RECEIPT FILE...",
  "delivery RECEIPT MAX_BYTES FILE...",
  "receive TRANSFER",
].join("\n");

export async function command(args: string[]) {
  const [verb, ...fields] = args;
  if (!verb || verb === "--help") {
    return HELP;
  }
  if (verb === "diagnostics") {
    return diagnostics((await materials(fields.slice(1))).reg, positive(fields[0], 200));
  }
  if (verb === "find") {
    return inspectRow(await readBounded(required(fields[1]), BUDGET.file), positive(fields[0], BUDGET.rows));
  }
  if (verb === "compare-files") {
    const before = await readBounded(required(fields[0]), BUDGET.file);
    const after = await readBounded(required(fields[1]), BUDGET.file);
    return comparePallets(before, after, positive(fields[2], 200));
  }
  if (verb === "invoices") {
    const input = await materials(fields.slice(3));
    return accountInvoices(input.reg, key(fields[0]), positive(fields[1], 100_000), positive(fields[2], 200));
  }
  if (verb === "coverage") {
    const input = await materials(fields.slice(5));
    return coverageWindows(input.reg, key(fields[0]), key(fields[1]), positive(fields[2], 100_000),
      positive(fields[3], 100_000), positive(fields[4], 200));
  }
  if (verb === "detached") {
    const receipt = await json(required(fields[0]));
    const original = await readBounded(required(fields[2]), BUDGET.file);
    return detachedProof(receipt, positive(fields[1], 36_000), original);
  }
  if (verb === "proof") {
    const receipt = await json(required(fields[0]));
    const original = await readBounded(required(fields[2]), BUDGET.file);
    return proveReference((await materials(fields.slice(3))).reg, receipt, positive(fields[1], 36_000), original);
  }
  if (verb === "changes") {
    return originChanges((await materials(fields.slice(1))).reg, await json(required(fields[0])));
  }
  if (verb === "reaudit") {
    const cut = fields.indexOf("--");
    if (cut < 3 || cut === fields.length - 1 || fields.indexOf("--", cut + 1) !== -1) {
      throw new RangeError("reaudit DAY NOTICES RECEIPT... -- FILE...");
    }
    const day = positive(fields[0], 100_000);
    const notices = await json(required(fields[1]));
    const receipts = [];
    for (const path of fields.slice(2, cut)) {
      receipts.push(await json(required(path)));
    }
    return reaudit((await materials(fields.slice(cut + 1))).reg, notices, receipts, day);
  }
  if (verb === "chronology" || verb === "activity") {
    const { reg } = await materials(fields.slice(5));
    const account = key(fields[0]);
    const subject = key(fields[1]);
    const first = positive(fields[2], 100_000);
    const last = positive(fields[3], 100_000);
    const limit = positive(fields[4], 200);
    return verb === "chronology"
      ? chronology(reg, account, subject, first, last, limit)
      : depotActivity(reg, account, subject, first, last, limit);
  }
  if (verb === "inventory") {
    return inventory((await materials(fields)).reg);
  }
  if (verb === "receive") {
    const limit = Math.ceil(BUDGET.bytes / 3) * 4 + 13 * 1024 * 1024;
    return unpack(await json(required(fields[0]), limit));
  }
  if (verb === "verify" || verb === "inspect" || verb === "delivery") {
    const saved = await json(required(fields[0]));
    const { reg, raw } = await materials(fields.slice(verb === "delivery" ? 2 : 1));
    if (verb === "inspect") {
      return inspectOriginals(reg, saved);
    }
    if (verb === "verify") {
      return verify(reg, saved);
    }
    const packet = prepare(reg, raw, saved, positive(fields[1], BUDGET.bytes));
    return packet.accepted ? { certificate: packet.certificate, size: packet.transferred,
      originals: packet.originals.map(row => ({ pallet: row.pallet, base64: row.bytes.toString("base64") })) } : packet;
  }
  if (verb === "review") {
    const owner = key(fields[0]);
    const day = positive(fields[1], 100_000);
    const limit = positive(fields[2], 200);
    return network((await materials(fields.slice(3))).reg, owner, day, limit);
  }
  if (verb === "stock") {
    const owner = key(fields[0]);
    const depot = key(fields[1]);
    const day = positive(fields[2], 100_000);
    const limit = positive(fields[3], 200);
    return stockAvailability((await materials(fields.slice(4))).reg, owner, depot, day, limit);
  }
  if (verb === "compare") {
    const position = fields.indexOf("--", 4);
    if (position <= 4 || position === fields.length - 1 || fields.indexOf("--", position + 1) !== -1) {
      throw new RangeError("before and after files separated by --");
    }
    const before = (await materials(fields.slice(4, position))).reg;
    const after = (await materials(fields.slice(position + 1))).reg;
    return compareClaim(before, after, ...scene(fields));
  }
  if (verb === "claim" || verb === "sign") {
    const params = scene(fields);
    const { reg } = await materials(fields.slice(verb === "sign" ? 5 : 4));
    if (verb === "claim") {
      return authorize(reg, ...params);
    }
    const saved = sign(reg, ...params);
    if (!saved) {
      return { written: false, reasons: authorize(reg, ...params).reasons };
    }
    await writeFile(required(fields[4]), JSON.stringify(saved) + "\n", { flag: "wx" });
    return { written: true, saved };
  }
  throw new RangeError(HELP);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await command(process.argv.slice(2));
    process.stdout.write((typeof result === "string" ? result : JSON.stringify(result, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  }
}
