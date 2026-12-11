import { BUDGET, int, key } from "../bundle/dictionary.js";
import { sha, type Source } from "../bundle/pallet.js";
import { authorize } from "../claims/eligibility.js";
import { sourceOrder, uniqueSources, type Registry } from "../desk/registry.js";

interface Data {
  account: string;
  serial: string;
  ticket: string;
  day: number;
  authorizedCents: number;
  originals: { pallet: number; digest: string }[];
  evidence: Source[];
}
export interface Certificate extends Data {
  format: "warranty-certificate/5";
  seal: string;
}

function checksum(data: Data) {
  return sha(Buffer.from(JSON.stringify(data)));
}

export function sign(reg: Registry, account: string, serial: string, ticket: string, day: number): Certificate | null {
  const decision = authorize(reg, account, serial, ticket, day);
  if (decision.status !== "authorized") {
    return null;
  }
  const evidence = uniqueSources(decision.evidence);
  const originals = Array.from(new Set(evidence.map(item => item.id))).map(pallet => ({ pallet, digest: reg.files.get(pallet)!.sha }));
  const data = { account, serial, ticket, day, authorizedCents: decision.amount!, originals, evidence };
  return { format: "warranty-certificate/5", ...data, seal: checksum(data) };
}

export function record(raw: unknown, fields: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("receipt object required");
  }
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== fields.length || fields.some(field => !Object.hasOwn(row, field))) {
    throw new RangeError("unknown receipt fields");
  }
  return row;
}

function hex(str: unknown) {
  if (typeof str !== "string" || !/^[a-f0-9]{64}$/.test(str)) {
    throw new RangeError("unrecognizable digest");
  }
  return str;
}

export function parseCertificate(input: unknown): Certificate {
  const row = record(input, ["format", "account", "serial", "ticket", "day", "authorizedCents", "originals", "evidence", "seal"]);
  if (row.format !== "warranty-certificate/5" || !Array.isArray(row.originals) || !row.originals.length
      || row.originals.length > BUDGET.files || !Array.isArray(row.evidence)
      || !row.evidence.length || row.evidence.length > 36_000) {
    throw new RangeError("invalid receipt limits");
  }
  let prior = 0;
  const originals = row.originals.map(raw => {
    const fields = record(raw, ["pallet", "digest"]);
    const pallet = int(fields.pallet, prior + 1, 0xffffffff, "physical pallet");
    prior = pallet;
    return { pallet, digest: hex(fields.digest) };
  });
  const valid = new Set(originals.map(row => row.pallet));
  const evidence: Source[] = [];
  for (const raw of row.evidence) {
    const part = record(raw, ["id", "row", "offset", "length", "sha"]);
    const id = int(part.id, 1, 0xffffffff, "pallet");
    const offset = int(part.offset, 68, BUDGET.file - 1, "evidence offset");
    const parsed = { id, row: int(part.row, 1, BUDGET.rows, "row"), offset,
      length: int(part.length, 1, BUDGET.file - offset, "evidence length"), sha: hex(part.sha) };
    const last = evidence.at(-1);
    if (!valid.has(id) || last && sourceOrder(last, parsed) >= 0) {
      throw new RangeError("duplicated evidence or wrong original");
    }
    evidence.push(parsed);
  }
  const expected = { account: key(row.account), serial: key(row.serial), ticket: key(row.ticket),
    day: int(row.day, 1, 100_000, "day"), authorizedCents: int(row.authorizedCents, 1, 100_000_000, "authorized cents"),
    originals, evidence };
  const seal = hex(row.seal);
  if (checksum(expected) !== seal) {
    throw new RangeError("certificate checksum differs");
  }
  return { format: row.format, ...expected, seal };
}

export function verify(input: Registry, receipt: unknown) {
  let original;
  try {
    original = parseCertificate(receipt);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false as const, status: error.message };
  }
  const missing = original.originals.filter(row => input.files.get(row.pallet)?.sha !== row.digest);
  if (missing.length) {
    return { valid: false as const, status: "originals missing or changed", missing: missing.map(row => row.pallet) };
  }
  const replay = sign(input, original.account, original.serial, original.ticket, original.day);
  if (!replay || replay.seal !== original.seal) {
    return { valid: false as const, status: "claim replay differs" };
  }
  return { valid: true as const };
}
