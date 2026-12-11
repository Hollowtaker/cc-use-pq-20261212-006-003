import assert from "node:assert/strict";
import { registry } from "../src/desk/registry.js";
import { authorize } from "../src/claims/eligibility.js";
import { sign } from "../src/handoff/certificate.js";
import { prepare, unpack } from "../src/handoff/delivery.js";
import { damaged, dossier, owner, serial, ticket } from "./fixtures.js";

const data = dossier();
const bad = registry([data.paperwork, data.supply, damaged(data.audit, 1)]);
const held = authorize(bad, owner, serial, ticket, 22);
assert.equal(held.status, "held");
assert.ok(held.reasons.includes("independent inspection missing or declined"));
assert.equal(sign(bad, owner, serial, ticket, 22), null);
const available = registry(data.full);
const proof = sign(available, owner, serial, ticket, 22);
assert.ok(proof);
assert.equal(proof.authorizedCents, 4500);
const bytes = data.full.reduce((sum, part) => sum + part.length, 0);
const result = prepare(available, data.full, proof, bytes);
assert.equal(result.accepted, true);
assert.deepEqual(unpack({ certificate: proof, size: bytes, originals: result.originals
  .map(row => ({ pallet: row.pallet, base64: row.bytes.toString("base64") })).reverse() }), { valid: true });
assert.equal(prepare(available, data.full, proof, bytes - 1).accepted, false);
console.log(JSON.stringify({ held: held.reasons, authorizedCents: proof.authorizedCents, bytes }));
