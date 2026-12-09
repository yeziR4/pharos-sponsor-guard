#!/usr/bin/env node
// Optional bonus C: two authorised accounts share one remaining sponsorship slot.
//
//   node --env-file=.env scripts/verify-concurrency.mjs               # dry run: predictions only
//   node --env-file=.env scripts/verify-concurrency.mjs --broadcast   # one tx per account
//
// Needs MICRO_SPONSOR (the dedicated micro-pool sponsor) and TARGET in .env. It uses KEY_A and
// KEY_B. Both transactions are signed first and broadcast in the same tick; the result is judged
// from the confirmed block number and transaction index of each receipt.

import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Interface, getAddress } from "ethers";
import { ATLANTIC, addressOf, createRpc, preflight, raceSponsored, signTx53, toMarkdown } from "../src/index.mjs";

const { values: flags } = parseArgs({ options: { broadcast: { type: "boolean" }, out: { type: "string", default: "evidence" } } });
const env = process.env;
// The organisers' starter-kit variable names are accepted alongside this repo's.
env.KEY_A ||= env.PRIVATE_KEY_A;
env.KEY_B ||= env.PRIVATE_KEY_B;
env.MICRO_SPONSOR ||= env.PHAROS_RACE_POOL_SPONSOR;
for (const k of ["KEY_A", "KEY_B", "MICRO_SPONSOR"]) {
  if (!env[k]) { console.error(`missing ${k} in the environment (see .env.example)`); process.exit(1); }
}
// No pacing here: the two broadcasts must leave together.
const rpc = createRpc(env.PSG_RPC_URL || env.PHAROS_RPC_URL || ATLANTIC.rpcUrl, { minIntervalMs: 0 });
const SPONSOR = getAddress(env.MICRO_SPONSOR);
const TARGET = getAddress(env.TARGET || env.PHAROS_REFERENCE_APP || ATLANTIC.referenceApp);
const app = new Interface([`function ${env.TARGET_SIG ?? "run(uint256)"}`]);
const data = app.encodeFunctionData(app.fragments[0], [BigInt(env.ARG_OK ?? 1)]);
const jsonSafe = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

const entries = [];
for (const label of ["A", "B"]) {
  const key = env[`KEY_${label}`];
  const report = await preflight(rpc, { from: addressOf(key), payer: SPONSOR, to: TARGET, data });
  console.log(`${label} ${addressOf(key)}  guard: ${report.verdict} ${report.outcome} ${report.checks.filter((c) => c.status === "fail").map((c) => c.code).join(",")}`);
  if (report.tx) entries.push({ label, sender: addressOf(key), ...signTx53(report.tx, key) });
}
if (!flags.broadcast) { console.log("\ndry run: nothing was broadcast. Each account individually passing is expected - the slot is only contested on-chain."); process.exit(0); }
if (entries.length < 2) { console.error("could not build both transactions"); process.exit(1); }

const { ordered, verdict } = await raceSponsored(rpc, entries.map(({ label, raw, hash }) => ({ label, raw, hash })));
console.log("\nexecution order reconstructed from receipts:");
for (const line of verdict.summary) console.log("  " + line);
console.log(`\n${verdict.ok ? "PASS" : "FAIL"}: sponsor approved ${verdict.approved} of ${ordered.length} concurrent requests${verdict.sameBlock ? " (same block)" : " (different blocks: rerun for a same-block race)"}`);

const included = ordered.filter((o) => o.attribution?.block !== undefined).map((o) => o.attribution);
const labels = Object.fromEntries(entries.map((e) => [e.sender.toLowerCase(), e.label]));
mkdirSync(flags.out, { recursive: true });
writeFileSync(`${flags.out}/concurrency.json`, jsonSafe({ sponsor: SPONSOR, target: TARGET, ordered, verdict }) + "\n");
writeFileSync(`${flags.out}/concurrency.md`, [`# Concurrent requests on a one-slot pool`, "", `Sponsor \`${SPONSOR}\`. Approved: ${verdict.approved} of ${ordered.length}. Same block: ${verdict.sameBlock}.`, "", ...verdict.summary.map((s) => `- ${s}`), "", included.length ? toMarkdown({ rows: included, totals: {} }, { labels }) : ""].join("\n") + "\n");
console.log(`wrote ${flags.out}/concurrency.md and ${flags.out}/concurrency.json`);
process.exitCode = verdict.ok ? 0 : 2;
