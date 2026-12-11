import { BUDGET, int } from "../bundle/dictionary.js";
import { readPallet, sha } from "../bundle/pallet.js";
import { registry, type Registry } from "../desk/registry.js";
import { parseCertificate, record, verify } from "./certificate.js";

export function prepare(input: Registry, raw: readonly Buffer[], proof: unknown, maximum: number) {
  int(maximum, 1, BUDGET.bytes, "transfer budget");
  if (!verify(input, proof).valid) {
    return { accepted: false as const, reason: "original claim unavailable" };
  }
  const certificate = parseCertificate(proof);
  const stock = new Map(raw.map(file => [sha(file), file]));
  const originals = [];
  let transferred = 0;
  for (const row of certificate.originals) {
    const file = stock.get(row.digest);
    if (!file) {
      return { accepted: false as const, reason: "original absent from transfer cache", pallet: row.pallet };
    }
    transferred += file.length;
    originals.push({ pallet: row.pallet, bytes: file });
  }
  if (transferred > maximum) {
    return { accepted: false as const, reason: "transfer budget insufficient", bytes: transferred };
  }
  if (!verify(registry(originals.map(r => r.bytes)), certificate).valid) {
    return { accepted: false as const, reason: "standalone replay differs" };
  }
  return { accepted: true as const, certificate, originals, transferred };
}

export function unpack(input: unknown) {
  try {
    const box = record(input, ["certificate", "originals", "size"]);
    const certificate = parseCertificate(box.certificate);
    if (!Array.isArray(box.originals) || box.originals.length !== certificate.originals.length) {
      throw new RangeError("incomplete transfer");
    }
    const desired = new Map(certificate.originals.map(item => [item.pallet, item.digest]));
    const saved = new Set<number>();
    let budget = int(box.size, 1, BUDGET.bytes, "transfer bytes");
    const found = [];
    for (const entry of box.originals) {
      const row = record(entry, ["pallet", "base64"]);
      const pallet = int(row.pallet, 1, 0xffffffff, "pallet number");
      if (saved.has(pallet) || !desired.has(pallet)) {
        throw new RangeError("duplicate or unexpected pallet");
      }
      if (typeof row.base64 !== "string" || !row.base64.length || row.base64.length % 4 !== 0
          || row.base64.length > Math.ceil(Math.min(BUDGET.file, budget) / 3) * 4
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(row.base64)) {
        throw new RangeError("invalid transport encoding");
      }
      const bytes = Buffer.from(row.base64, "base64");
      if (bytes.toString("base64") !== row.base64 || bytes.length > budget || bytes.length > BUDGET.file
          || sha(bytes) !== desired.get(pallet) || readPallet(bytes).number !== pallet) {
        throw new RangeError("original does not match transfer entry");
      }
      saved.add(pallet);
      budget -= bytes.length;
      found.push(bytes);
    }
    if (budget) {
      throw new RangeError("transfer size does not agree");
    }
    return verify(registry(found), certificate);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false as const, status: error.message };
  }
}

export function inspectOriginals(reg: Registry, input: unknown) {
  const certificate = parseCertificate(input);
  const hashed = new Map(certificate.originals.map(row => [row.pallet, row.digest]));
  const indexes = new Map(certificate.originals.map(row => [row.pallet,
    new Map(reg.files.get(row.pallet)?.rows.map(item => [item.source.row, item]) ?? [])]));
  const results = certificate.evidence.map(row => {
    const pallet = reg.files.get(row.id);
    const item = indexes.get(row.id)?.get(row.row);
    const status = !pallet ? "missing pallet" : !item ? "missing row"
      : item.source.sha !== row.sha || item.source.offset !== row.offset || item.source.length !== row.length ? "row changed"
      : pallet.sha !== hashed.get(row.id) ? "pallet changed" : "confirmed";
    return { row, status, type: item?.event.type ?? null };
  });
  return { ticket: certificate.ticket, results, confirmed: results.filter(row => row.status === "confirmed").length };
}
