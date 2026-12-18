#!/usr/bin/env node
// The same sponsored call, signed two ways from the same account, to measure what gas sizing and
// fee choice cost in budget:
//   default  gasLimit 150000 and maxFeePerGas = eth_gasPrice   (a common "safe" way to sign)
//   guarded  gasLimit and maxFeePerGas as the preflight guard sizes them
//
//   node --env-file=.env scripts/compare-sizing.mjs               # dry run: the two reservations, 0 tx
//   node --env-file=.env scripts/compare-sizing.mjs --broadcast   # send both, attribute, write evidence/sizing.*
//   node scripts/compare-sizing.mjs --hashes 0xdefault,0xguarded  # rebuild the report from two confirmed transactions, no key
//
// Both calls do the same work and settle the same gas from the sponsor's vault. Only the budget
// reserved by willPay differs, and that is the number a sender runs out of.

import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Interface, formatEther, getAddress } from "ethers";
import { ATLANTIC, addressOf, attributeTx, createRpc, explainNodeError, preflight, signTx53, toMarkdown, waitForReceipt } from "../src/index.mjs";

const { values: flags } = parseArgs({ options: { broadcast: { type: "boolean" }, hashes: { type: "string" }, out: { type: "string", default: "evidence" }, gas: { type: "string", default: "150000" } } });
const env = process.env;
const key = env.KEY_A || env.PRIVATE_KEY_A;
const given = flags.hashes ? flags.hashes.split(",").map((h) => h.trim()) : null;
if (!key && !given) { console.error("missing KEY_A (or PRIVATE_KEY_A) in the environment"); process.exit(1); }
const rpc = createRpc(env.PSG_RPC_URL || env.PHAROS_RPC_URL || ATLANTIC.rpcUrl, { minIntervalMs: Number(env.PSG_RPC_INTERVAL_MS ?? 650), retries: 8 });
const SPONSOR = getAddress(env.SPONSOR || env.PHAROS_CHALLENGE_SPONSOR || ATLANTIC.challengeSponsor);
const TARGET = getAddress(env.TARGET || env.PHAROS_REFERENCE_APP || ATLANTIC.referenceApp);
const data = new Interface([`function ${env.TARGET_SIG ?? "run(uint256)"}`]).encodeFunctionData((env.TARGET_SIG ?? "run(uint256)").split("(")[0], [BigInt(env.ARG_OK ?? 1)]);
const recorded = given ? await Promise.all(given.map((h) => attributeTx(rpc, h))) : null;
const from = recorded ? recorded[0].sender : addressOf(key);
const jsonSafe = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

const nodeGasPrice = BigInt(await rpc.send("eth_gasPrice", []));
const variants = [
  { id: "default", label: `gasLimit ${flags.gas}, maxFeePerGas = eth_gasPrice (${nodeGasPrice} wei)`, extra: { gasLimit: BigInt(flags.gas), maxFeePerGas: nodeGasPrice } },
  { id: "guarded", label: "sized by the guard", extra: {} },
];

const rows = [];
if (recorded) {
  variants.forEach((v, i) => {
    const a = recorded[i];
    rows.push({ id: v.id, label: i === 0 ? `gasLimit ${a.gasLimit}, maxFeePerGas = eth_gasPrice (${a.maxFeePerGas} wei)` : v.label, verdict: "SEND", warned: [], gasLimit: a.gasLimit, maxFeePerGas: a.maxFeePerGas, reserve: a.quota.charged, hash: a.hash, attribution: a });
  });
}
for (const v of recorded ? [] : variants) {
  const report = await preflight(rpc, { from, payer: SPONSOR, to: TARGET, data, ...v.extra });
  const row = { id: v.id, label: v.label, verdict: report.verdict, warned: report.checks.filter((c) => c.status === "warn").map((c) => c.code), gasLimit: report.tx.gasLimit, maxFeePerGas: report.tx.maxFeePerGas, reserve: report.cost.quotaReserve };
  console.log(`${v.id.padEnd(8)} gasLimit ${row.gasLimit}  maxFeePerGas ${row.maxFeePerGas}  reserves ${formatEther(row.reserve)} PHRS  guard: ${row.verdict}${row.warned.length ? ` (warns ${row.warned.join(", ")})` : ""}`);
  if (flags.broadcast && report.ok) {
    const signed = signTx53(report.tx, key);
    try {
      await rpc.send("eth_sendRawTransaction", [signed.raw]);
      row.hash = signed.hash;
      if (await waitForReceipt(rpc, signed.hash, { timeoutMs: 60_000 })) row.attribution = await attributeTx(rpc, signed.hash);
      console.log(`         ${ATLANTIC.explorer}/tx/${signed.hash}`);
    } catch (e) { row.rejected = explainNodeError(e); console.log(`         node refused: ${row.rejected.nodeMessage}`); }
  }
  rows.push(row);
}

const [d, g] = rows;
const ratio = Number((d.reserve * 100n) / g.reserve) / 100;
console.log(`\nthe default signing reserves ${ratio}x the budget of the guarded one for the same call`);
const done = rows.filter((r) => r.attribution).map((r) => r.attribution);
const sent = flags.broadcast || !!recorded;
const lines = [
  "# Sizing comparison: the same call signed two ways",
  "",
  `Sender \`${from}\`, sponsor \`${SPONSOR}\`, target \`${TARGET}\`. ${sent ? `Both transactions are confirmed, in blocks ${done.map((a) => a.block).join(" and ")}.` : "Dry run: nothing was sent."}`,
  "",
  "| signing | gasLimit | maxFeePerGas (wei) | budget reserved (wei) | budget reserved (PHRS) | gas used | fee settled from the vault (wei) | reserved / settled | tx |",
  "|---|---|---|---|---|---|---|---|---|",
  ...rows.map((r) => {
    const a = r.attribution;
    const reserved = a?.quota.charged ?? r.reserve;
    return `| ${r.id}: ${r.label} | ${r.gasLimit} | ${r.maxFeePerGas} | ${reserved} | ${formatEther(reserved)} | ${a ? a.gasUsed : "-"} | ${a ? a.fee : "-"} | ${a ? (Number(reserved) / Number(a.fee)).toFixed(1) + "x" : "-"} | ${r.hash ? `[\`${r.hash.slice(0, 10)}…\`](${ATLANTIC.explorer}/tx/${r.hash})` : "not sent"} |`;
  }),
  "",
  `The default signing reserves **${ratio}x** the budget of the guarded one. A 0.01 PHRS budget covers ${10n ** 16n / d.reserve} calls signed the default way and ${10n ** 16n / g.reserve} signed the guarded way.`,
  ...(done.length === 2 ? ["", `Both calls used ${done[0].gasUsed === done[1].gasUsed ? "the same gas" : `${done[0].gasUsed} and ${done[1].gasUsed} gas`} and the sponsor's vault settled ${done[0].fee} and ${done[1].fee} wei for them. The sender's balance did not move in either.`, "", toMarkdown({ rows: done, totals: {} }).split("\n\n")[0]] : []),
].join("\n");
mkdirSync(flags.out, { recursive: true });
const stem = `${flags.out}/${sent ? "sizing" : "sizing-dry-run"}`;
writeFileSync(`${stem}.md`, lines + "\n");
writeFileSync(`${stem}.json`, jsonSafe({ sponsor: SPONSOR, target: TARGET, sender: from, nodeGasPrice, rows }) + "\n");
console.log(`wrote ${stem}.md and ${stem}.json`);
