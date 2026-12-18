#!/usr/bin/env node
// Re-check the submitted on-chain evidence from public data. No key, no transaction.
//
//   npm run reproduce              # every transaction in evidence/run.json, about two minutes
//   npm run reproduce -- --quick   # the B control and one transaction of each kind
//
// For each recorded transaction it attributes the fee again from the chain (sender balance at
// N-1 and N, receipt, sponsor log, budget at N-1 and N, vault settlement) and compares the
// result, field by field, with what the run recorded. Then it re-derives the run's invariants.
// Exit code 0 means the chain still says what the write-up says.

import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ATLANTIC, Kind, Paid, attributeTx, createRpc } from "../src/index.mjs";

const { values: flags } = parseArgs({ options: { quick: { type: "boolean" }, file: { type: "string", default: "evidence/run.json" } } });
const env = process.env;
const rpc = createRpc(env.PSG_RPC_URL || env.PHAROS_RPC_URL || ATLANTIC.rpcUrl, { minIntervalMs: Number(env.PSG_RPC_INTERVAL_MS ?? 650), retries: 8 });
const run = JSON.parse(readFileSync(flags.file, "utf8"));
const big = (v) => (v === null || v === undefined ? null : BigInt(v));

let cases = run.results.filter((r) => r.hash && r.attribution);
if (flags.quick) {
  const seen = new Set();
  cases = cases.filter((r) => r.id === "CTRL" || (!seen.has(r.attribution.kind) && seen.add(r.attribution.kind)));
}

console.log(`re-checking ${cases.length} transactions from ${flags.file} against chain ${ATLANTIC.chainId}\n`);
let bad = 0;
const fresh = {};
for (const c of cases) {
  const want = c.attribution;
  const got = await attributeTx(rpc, c.hash);
  fresh[c.id] = got;
  const fields = [
    ["kind", got.kind, want.kind],
    ["paid by", got.paidBy, want.paidBy],
    ["block", got.block, big(want.block)],
    ["gas used", got.gasUsed, big(want.gasUsed)],
    ["fee", got.fee, big(want.fee)],
    ["sender balance change", got.senderBalance.delta, big(want.senderBalance.delta)],
    ["budget reserved (sponsor log)", got.quota.charged, big(want.quota.charged)],
    ["budget before", got.quota.budget?.before ?? null, big(want.quota.budget?.before)],
    ["budget after", got.quota.budget?.after ?? null, big(want.quota.budget?.after)],
    ["vault debit", got.settlement?.debited ?? null, big(want.settlement?.debited)],
  ];
  const diff = fields.filter(([, a, b]) => a !== b);
  bad += diff.length;
  const who = got.paidBy === Paid.PAYER ? "sponsor" : got.paidBy === Paid.SENDER ? `sender ${c.who}` : got.paidBy;
  console.log(`${diff.length ? "DIFF" : "ok  "}  ${c.id.padEnd(4)} ${got.kind.padEnd(24)} block ${got.block}  fee ${got.fee} wei paid by ${who}`);
  console.log(`        ${ATLANTIC.explorer}/tx/${c.hash}`);
  for (const [name, a, b] of diff) console.log(`        ${name}: chain says ${a}, evidence says ${b}`);
}

// Invariants, derived again from what the chain returned just now.
const checks = [];
const of = (id) => fresh[id];
const refused = ["A1", "A2", "A3", "A4", "A5"].map(of).filter(Boolean);
if (refused.length) {
  checks.push([refused.every((r) => r.kind === Kind.REJECTED_SENDER_CHARGED && r.quota.budget.spent === 0n && r.settlement.debited === 0n && r.senderBalance.delta === r.fee),
    `${refused.length} refused request(s): each included, sender paid exactly gasUsed x price, no budget moved, vault not debited`]);
}
const sponsored = ["B1", "B2", "CTRL"].map(of).filter(Boolean);
if (sponsored.length) {
  checks.push([sponsored.every((r) => r.paidBy === Paid.PAYER && r.senderBalance.delta === 0n && r.settlement.reconciled && r.quota.charged === r.gasLimit * r.maxFeePerGas && r.quota.budget.spent === r.quota.charged),
    `${sponsored.length} sponsored request(s): sender balance unchanged, vault debit equals gasUsed x price for the block, budget fell by gasLimit x maxFeePerGas`]);
}
if (of("B2")) checks.push([of("B2").status === "reverted" && of("B2").sponsorApproved === true, "the reverted call was approved by the sponsor first, and its reservation was not returned"]);
if (of("CTRL")) {
  const start = big(run.before.accounts.B.quota.remaining);
  checks.push([of("CTRL").status === "success" && of("CTRL").quota.budget.before === start, `B's control succeeded, and B's budget just before it (${of("CTRL").quota.budget.before} wei) equals B's budget at the initial snapshot`]);
}
// The sizing pair (evidence/sizing.json): same call, two signings, different reservations.
if (existsSync("evidence/sizing.json")) {
  const sizing = JSON.parse(readFileSync("evidence/sizing.json", "utf8"));
  const [d, g] = await Promise.all(sizing.rows.map((row) => attributeTx(rpc, row.hash)));
  console.log(`\nsizing pair: default reserved ${d.quota.charged} wei, guarded reserved ${g.quota.charged} wei, both used ${d.gasUsed} / ${g.gasUsed} gas`);
  checks.push([d.quota.charged === big(sizing.rows[0].attribution.quota.charged) && g.quota.charged === big(sizing.rows[1].attribution.quota.charged) && d.quota.budget.spent === d.quota.charged && g.quota.budget.spent === g.quota.charged,
    "sizing pair: the budget reserved for each signing matches the record and the sender's budget readings"]);
  checks.push([d.gasUsed === g.gasUsed && d.fee === g.fee && d.paidBy === Paid.PAYER && g.paidBy === Paid.PAYER && d.senderBalance.delta === 0n && g.senderBalance.delta === 0n,
    `sizing pair: same gas and same vault fee for both, sender paid nothing, and the default signing reserved ${Number((d.quota.charged * 100n) / g.quota.charged) / 100}x the budget`]);
}

console.log("");
for (const [ok, text] of checks) { if (!ok) bad++; console.log(`${ok ? "holds " : "BROKEN"}  ${text}`); }
console.log(`\n${bad ? `${bad} difference(s) found` : "everything matches the submitted evidence"}  (${rpc.stats().requests} RPC requests)`);
process.exitCode = bad ? 2 : 0;
