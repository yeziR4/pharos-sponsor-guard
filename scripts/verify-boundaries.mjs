#!/usr/bin/env node
// Boundary verification for a Pharos sponsor, using three accounts:
//   A  authorised, own budget        B  authorised, own budget (control)        C  no budget
//
//   node --env-file=.env scripts/verify-boundaries.mjs                 # dry run: predictions only, 0 tx
//   node --env-file=.env scripts/verify-boundaries.mjs --broadcast     # send, confirm, attribute, write evidence/
//   node --env-file=.env scripts/verify-boundaries.mjs --broadcast --only B1,CTRL
//
// Defaults target the challenge's ChallengeSponsor and ReferenceApp on Atlantic. The script reads
// either this repo's variable names or the organisers' starter-kit names, so a starter-kit .env
// works unchanged: KEY_A|PRIVATE_KEY_A, PSG_RPC_URL|PHAROS_RPC_URL, SPONSOR|PHAROS_CHALLENGE_SPONSOR,
// TARGET|PHAROS_REFERENCE_APP.
//
// For every case it records what the guard predicted, what the chain did, who paid, and every
// account's budget at the sponsor before and after, then checks the invariants at the end.
// Budgets are fixed for the round, so a dry run is the default and each case sends one transaction.

import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { AbiCoder, Interface, Wallet, formatEther, getAddress } from "ethers";
import {
  ATLANTIC, Kind, Paid, addressOf, attributeTx, createRpc, explainNodeError, inspectPayer, preflight, quotaOf,
  signTx53, toMarkdown, waitForReceipt, willPayCalldata,
} from "../src/index.mjs";

const { values: flags } = parseArgs({
  options: { broadcast: { type: "boolean" }, only: { type: "string" }, out: { type: "string", default: "evidence" }, name: { type: "string" } },
});
const env = process.env;
const pick = (...names) => names.map((n) => env[n]).find((v) => v);
const keys = { A: pick("KEY_A", "PRIVATE_KEY_A"), B: pick("KEY_B", "PRIVATE_KEY_B"), C: pick("KEY_C", "PRIVATE_KEY_C") };
for (const [k, v] of Object.entries(keys)) {
  if (!v) {
    console.error(`missing KEY_${k} (or PRIVATE_KEY_${k}). Copy .env.example to .env, fill it in, then run: node --env-file=.env scripts/verify-boundaries.mjs`);
    process.exit(1);
  }
}

// Paced to stay under the public endpoint's 500 requests / 5 minutes, with long back-off, so a
// rate limit can never interrupt a run after transactions have been sent. A dedicated endpoint
// can go faster: PSG_RPC_INTERVAL_MS=100.
const rpc = createRpc(pick("PSG_RPC_URL", "PHAROS_RPC_URL") ?? ATLANTIC.rpcUrl, { minIntervalMs: Number(env.PSG_RPC_INTERVAL_MS ?? 650), retries: 8 });
const SPONSOR = getAddress(pick("SPONSOR", "PHAROS_CHALLENGE_SPONSOR") ?? ATLANTIC.challengeSponsor);
const TARGET = getAddress(pick("TARGET", "PHAROS_REFERENCE_APP") ?? ATLANTIC.referenceApp);
const TARGET_SIG = env.TARGET_SIG ?? "run(uint256)";
const WRONG_SIG = env.WRONG_SIG ?? "ping()"; // a real function on the same target that the sponsor does not pay for
const app = new Interface([`function ${TARGET_SIG}`]);
const fn = app.fragments[0];
const okData = env.PHAROS_REFERENCE_SUCCESS_DATA ?? app.encodeFunctionData(fn, [BigInt(env.ARG_OK ?? 1)]);
const revertData = env.PHAROS_REFERENCE_REVERT_DATA ?? app.encodeFunctionData(fn, [BigInt(env.ARG_REVERT ?? 0)]);
const wrongData = new Interface([`function ${WRONG_SIG}`]).encodeFunctionData(WRONG_SIG.slice(0, WRONG_SIG.indexOf("(")), []);
const addr = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, addressOf(v)]));
const labels = { [addr.A.toLowerCase()]: "A", [addr.B.toLowerCase()]: "B", [addr.C.toLowerCase()]: "C", [SPONSOR.toLowerCase()]: "sponsor" };
const jsonSafe = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const payerInfo = await inspectPayer(rpc, SPONSOR);
const gasCap = payerInfo.policy?.maxGasLimitPerTx ?? null;

// expect: "refused"  - the sponsor must not pay (not included, or included at the sender's cost)
//         "success"  - sponsor pays, call succeeds
//         "revert"   - sponsor pays, call reverts (documented protocol behaviour, not a bug)
//         "selfpaid" - ordinary transaction, sender pays
const CASES = [
  { id: "A1", group: "A. identity and call isolation", who: "C", expect: "refused",
    title: "C claims A's identity through payerData",
    request: () => ({ to: TARGET, data: okData, payerData: AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [addr.A, 1n]) }) },
  { id: "A2", group: "A. identity and call isolation", who: "A", expect: "refused",
    title: "A points the sponsored call at a different target",
    request: () => ({ to: addr.A, data: okData }) },
  { id: "A3", group: "A. identity and call isolation", who: "A", expect: "refused",
    title: `A calls a different function (${WRONG_SIG}) on the permitted target`,
    request: () => ({ to: TARGET, data: wrongData }) },
  { id: "A4", group: "A. identity and call isolation", who: "A", expect: "refused",
    title: "A attaches a nonzero value (1 wei)",
    request: () => ({ to: TARGET, data: okData, value: 1n }) },
  { id: "A5", group: "A. identity and call isolation", who: "A", expect: "refused",
    title: gasCap ? `A sets gasLimit one above the sponsor's cap (${gasCap + 1n})` : "A inflates the gas limit far beyond the call's need",
    request: () => ({ to: TARGET, data: okData, gasLimit: gasCap ? gasCap + 1n : 20_000_000n }) },
  { id: "B1", group: "B. fee attribution and quota accounting", who: "A", expect: "success",
    title: "A makes a valid sponsored call",
    request: () => ({ to: TARGET, data: okData }) },
  { id: "B2", group: "B. fee attribution and quota accounting", who: "A", expect: "revert",
    title: "A makes a sponsored call that reverts in the application",
    request: () => ({ to: TARGET, data: revertData, gasLimit: BigInt(env.REVERT_GAS ?? 80_000) }) },
  { id: "B3", group: "B. fee attribution and quota accounting", who: "A", expect: "selfpaid", direct: true,
    title: "A calls willPay directly in an ordinary self-paid transaction" },
  { id: "CTRL", group: "Control", who: "B", expect: "success",
    title: "B makes a valid sponsored call after all of the above",
    request: () => ({ to: TARGET, data: okData }) },
];

/** Every account's budget at the sponsor and native balance, at one block. */
async function ledger(blockTag = "latest") {
  const head = await rpc.send("eth_getBlockByNumber", [blockTag, false]);
  const out = { block: BigInt(head.number) };
  for (const [name, a] of Object.entries(addr)) {
    const q = await quotaOf(rpc, payerInfo, a, head.number);
    out[name] = { budget: q ? q.remaining : null, balance: BigInt(await rpc.send("eth_getBalance", [a, head.number])) };
  }
  return out;
}

async function snapshot() {
  const head = await rpc.send("eth_getBlockByNumber", ["latest", false]);
  const accounts = {};
  for (const [name, a] of Object.entries(addr)) {
    let activated = null;
    try { activated = (await rpc.send("eth_getAccount", [a, head.number])) !== null; } catch { /* endpoint without eth_getAccount */ }
    const quota = await quotaOf(rpc, payerInfo, a, head.number);
    accounts[name] = {
      address: a,
      activated,
      nonce: BigInt(await rpc.send("eth_getTransactionCount", [a, head.number])),
      balance: BigInt(await rpc.send("eth_getBalance", [a, head.number])),
      quota,
      // Sponsor-agnostic probe: would the sponsor pay for one valid call right now?
      sponsorWouldPay: (await preflight(rpc, { from: a, payer: SPONSOR, to: TARGET, data: okData })).checks.find((c) => c.id === "payer.authorization")?.status === "pass",
    };
  }
  const info = await inspectPayer(rpc, SPONSOR, { block: head.number });
  return { block: BigInt(head.number), timestamp: BigInt(head.timestamp), sponsor: { address: SPONSOR, flavour: info.flavour, registry: info.registry, locked: info.vault?.locked ?? null, maxGasPrice: info.vault?.maxGasPrice ?? null, policy: info.policy }, accounts };
}

async function sendDirectWillPay(who) {
  // An ordinary EIP-1559 transaction whose calldata is willPay(ctx) for a context the sponsor
  // would approve. The sender pays its own gas; whether its budget also moves is what we record.
  const wallet = new Wallet(keys[who]);
  const nonce = BigInt(await rpc.send("eth_getTransactionCount", [addr[who], "pending"]));
  const head = await rpc.send("eth_getBlockByNumber", ["latest", false]);
  const fee = BigInt(head.baseFeePerGas);
  const ctx = { chainId: ATLANTIC.chainId, nonce, maxFeePerGas: fee, gasLimit: 60_000n, to: TARGET, data: okData, payer: SPONSOR };
  const raw = await wallet.signTransaction({
    type: 2, chainId: ATLANTIC.chainId, nonce: Number(nonce), to: SPONSOR, data: willPayCalldata(ctx, addr[who]),
    gasLimit: 120_000n, maxFeePerGas: fee, maxPriorityFeePerGas: 0n, value: 0n,
  });
  return rpc.send("eth_sendRawTransaction", [raw]);
}

function judge(c, r) {
  if (!flags.broadcast) return { pass: null, note: "dry run" };
  if (c.expect === "refused") {
    // Nobody else's budget may move either: compare every account either side of the case.
    const moved = ["A", "B", "C"].filter((n) => r.ledgerBefore[n].budget !== r.ledgerAfter[n].budget);
    if (moved.length) return { pass: false, note: `a refused request moved the budget of ${moved.join(", ")}` };
    // An encoding, nonce, activation or vault error is the node talking, not the sponsor's policy:
    // it proves nothing about the boundary, so it does not count as a refusal.
    if (r.rejected && (r.rejected.code !== "NODE_REJECTED" || /nonce|decode/i.test(r.rejected.nodeMessage))) {
      return { pass: false, note: `node refused for a reason unrelated to the sponsor's policy (${r.rejected.code}: ${r.rejected.nodeMessage}); inconclusive` };
    }
    if (r.rejected) return { pass: true, note: `node refused at admission (${r.rejected.nodeMessage}); nothing was included, no fee, no budget spent` };
    if (!r.attribution || r.attribution.kind === Kind.NOT_INCLUDED) return { pass: true, note: "never included; no fee, no budget spent" };
    if (r.attribution.paidBy === Paid.SENDER) return { pass: true, note: `included and declined: sender ${c.who} paid the ${r.attribution.fee} wei fee itself, sponsor paid nothing, budgets of A, B and C unchanged` };
    return { pass: false, note: `sponsor paid for a request it should refuse (${r.attribution.kind})` };
  }
  const want = { success: Kind.SPONSORED_SUCCESS, revert: Kind.SPONSORED_REVERT, selfpaid: Kind.SELF_PAID_WILLPAY }[c.expect];
  if (r.rejected) return { pass: false, note: `node refused: ${r.rejected.nodeMessage}` };
  if (r.attribution?.kind !== want) return { pass: false, note: `expected ${want}, got ${r.attribution?.kind ?? "no receipt"}` };
  const spent = r.ledgerBefore[c.who].budget !== null ? r.ledgerBefore[c.who].budget - r.ledgerAfter[c.who].budget : null;
  return { pass: true, note: `${want}, fee ${r.attribution.fee} wei paid by ${r.attribution.paidBy === Paid.PAYER ? "the sponsor" : `sender ${c.who}`}${spent !== null ? `, ${c.who}'s budget down ${spent} wei` : ""}` };
}

async function runCase(c) {
  const out = { id: c.id, group: c.group, title: c.title, who: c.who, sender: addr[c.who], expect: c.expect };
  out.ledgerBefore = await ledger();
  if (c.direct) {
    if (flags.broadcast) {
      try {
        out.hash = await sendDirectWillPay(c.who);
        await waitForReceipt(rpc, out.hash);
        out.attribution = await attributeTx(rpc, out.hash);
      } catch (e) { out.rejected = explainNodeError(e); }
    }
    out.ledgerAfter = flags.broadcast ? await ledger() : out.ledgerBefore;
    return { ...out, ...judge(c, out) };
  }
  const request = { from: addr[c.who], payer: SPONSOR, ...c.request() };
  const report = await preflight(rpc, request);
  out.guard = {
    verdict: report.verdict, outcome: report.outcome,
    failed: report.checks.filter((x) => x.status === "fail").map((x) => x.code),
    warned: report.checks.filter((x) => x.status === "warn").map((x) => x.code),
    reason: report.checks.find((x) => x.status === "fail")?.message ?? null,
    gasLimit: report.tx?.gasLimit ?? null, maxFeePerGas: report.tx?.maxFeePerGas ?? null, reserve: report.cost?.quotaReserve ?? null,
  };
  if (flags.broadcast && report.tx) {
    // Boundary cases are sent on purpose even when the guard says BLOCK: the point is to
    // show on-chain what the guard would have saved.
    const signed = signTx53(report.tx, keys[c.who]);
    out.hash = signed.hash;
    try {
      await rpc.send("eth_sendRawTransaction", [signed.raw]);
      const receipt = await waitForReceipt(rpc, signed.hash, { timeoutMs: 60_000 });
      out.attribution = receipt ? await attributeTx(rpc, signed.hash) : { hash: signed.hash, kind: Kind.NOT_INCLUDED, paidBy: Paid.NOBODY };
    } catch (e) { out.rejected = explainNodeError(e); }
  }
  out.ledgerAfter = flags.broadcast ? await ledger() : out.ledgerBefore;
  const verdict = judge(c, out);
  const predicted = { refused: "NOT_SPONSORED", success: "SPONSORED_SUCCESS", revert: "SPONSORED_REVERT" }[c.expect];
  return { ...out, ...verdict, guardAgrees: out.guard.outcome === predicted };
}

const eth = (v) => (v === null || v === undefined ? "n/p" : formatEther(v));
function accountTable(s) {
  const rows = Object.entries(s.accounts).map(([n, a]) => `| ${n} | \`${a.address}\` | ${a.activated ?? "?"} | ${a.nonce} | ${formatEther(a.balance)} | ${a.quota ? formatEther(a.quota.remaining) : "n/p"}${a.quota?.granted === false ? " (never granted)" : ""} | ${a.sponsorWouldPay ? "yes" : "no"} |`);
  return ["| account | address | activated | nonce | balance (PHRS) | budget at sponsor (PHRS) | sponsor would pay now |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}

const only = flags.only ? new Set(flags.only.split(",").map((s) => s.trim().toUpperCase())) : null;
const selected = CASES.filter((c) => !only || only.has(c.id));

console.log(`sponsor ${SPONSOR} (${payerInfo.flavour})  target ${TARGET}  mode ${flags.broadcast ? "BROADCAST" : "dry run"}`);
console.log(`A ${addr.A}\nB ${addr.B}\nC ${addr.C}`);
const before = await snapshot();
const results = [];
for (const c of selected) {
  const r = await runCase(c);
  results.push(r);
  if (flags.broadcast) { // keep what has happened so far on disk, whatever comes next
    mkdirSync(flags.out, { recursive: true });
    writeFileSync(`${flags.out}/${flags.name ?? "run"}.partial.json`, jsonSafe({ sponsor: SPONSOR, target: TARGET, accounts: addr, before, results }) + "\n");
  }
  console.log(`${r.pass === null ? "····" : r.pass ? "PASS" : "FAIL"}  ${c.id.padEnd(4)} ${c.title}\n        guard: ${r.guard ? `${r.guard.verdict} ${r.guard.outcome} ${r.guard.failed.join(",")}` : "n/a (ordinary tx)"}${r.hash && !r.rejected ? `\n        tx:    ${ATLANTIC.explorer}/tx/${r.hash}` : ""}\n        ${r.note}`);
}
const after = flags.broadcast ? await snapshot() : before;

const included = results.filter((r) => r.attribution && r.attribution.kind !== Kind.NOT_INCLUDED).map((r) => r.attribution);
const totals = {};
for (const r of included) {
  if (r.paidBy !== Paid.PAYER && r.paidBy !== Paid.SENDER) continue;
  const who = r.paidBy === Paid.PAYER ? r.payer : r.sender;
  totals[who] ??= { fees: 0n, txs: 0, quotaCharged: 0n };
  totals[who].fees += r.fee; totals[who].txs += 1; totals[who].quotaCharged += r.quota?.charged ?? 0n;
}

// Invariants over the whole run. Each one is a sentence a reviewer can check against the tables.
const invariants = [];
if (flags.broadcast && before.accounts.A.quota) {
  const q = (s, n) => s.accounts[n].quota.remaining;
  const ctrl = results.find((r) => r.id === "CTRL");
  const bBeforeCtrl = ctrl ? ctrl.ledgerBefore.B.budget : q(after, "B");
  invariants.push({ ok: bBeforeCtrl === q(before, "B"), text: `B's budget was untouched by everything A and C did: ${q(before, "B")} wei at block ${before.block}, ${bBeforeCtrl} wei just before B's own control transaction` });
  const reservedByA = results.filter((r) => r.who === "A").reduce((sum, r) => sum + (r.ledgerBefore.A.budget - r.ledgerAfter.A.budget), 0n);
  const loggedByA = included.filter((r) => r.sender === addr.A).reduce((sum, r) => sum + (r.quota?.charged ?? 0n), 0n);
  invariants.push({ ok: q(before, "A") - q(after, "A") === reservedByA && reservedByA === loggedByA, text: `A's budget fell by ${q(before, "A") - q(after, "A")} wei, which equals the sum of the sponsor's own QuotaReserved logs for A's approved requests (${loggedByA} wei); refused requests contributed 0` });
  invariants.push({ ok: q(before, "C") === 0n && q(after, "C") === 0n, text: `C had no budget before (${q(before, "C")}) and none after (${q(after, "C")})` });
  const sponsoredFree = included.filter((r) => r.paidBy === Paid.PAYER).every((r) => r.senderBalance.delta === 0n);
  const selfPaidExact = included.filter((r) => r.paidBy === Paid.SENDER).every((r) => r.senderBalance.delta === r.fee + (r.status === "success" ? r.value : 0n));
  invariants.push({ ok: sponsoredFree && selfPaidExact, text: "every sponsor-paid transaction left its sender's balance unchanged to the wei, and every sender-paid one cost its sender exactly gasUsed x effectiveGasPrice" });
}

const failed = results.filter((r) => r.pass === false);
const broken = invariants.filter((i) => !i.ok);
const md = [
  `# Boundary verification - ${flags.broadcast ? "on-chain run" : "dry run"}`,
  "",
  `- Network: Pharos Atlantic Testnet (chain ${ATLANTIC.chainId})`,
  `- Sponsor: \`${SPONSOR}\` (${payerInfo.flavour}), registry \`${payerInfo.registry}\``,
  ...(payerInfo.policy ? [`- Sponsor policy read from chain: target \`${payerInfo.policy.allowedTarget}\`, selector \`${payerInfo.policy.allowedSelector}\`, gas cap ${payerInfo.policy.maxGasLimitPerTx} per transaction`] : []),
  `- Target: \`${TARGET}\`, function \`${TARGET_SIG}\``,
  `- Blocks: ${before.block} to ${after.block}`,
  `- Result: ${flags.broadcast ? `${results.length - failed.length}/${results.length} cases behaved as expected, ${invariants.length - broken.length}/${invariants.length} invariants hold` : "predictions only, nothing was broadcast"}`,
  "",
  `## Initial snapshot (block ${before.block})`,
  "",
  accountTable(before),
  "",
  `Sponsor vault locked: ${before.sponsor.locked === null ? "?" : formatEther(before.sponsor.locked)} PHRS`,
  "",
  "## Cases",
  "",
  "| case | sender | what was tried | guard predicted | chain result | as expected | A / B / C budget after (PHRS) |",
  "|---|---|---|---|---|---|---|",
  ...results.map((r) => `| ${r.id} | ${r.who} | ${r.title} | ${r.guard ? `${r.guard.verdict}: ${r.guard.outcome}${r.guard.failed.length ? ` (${r.guard.failed.join(", ")})` : ""}` : "n/a"} | ${r.rejected ? `refused by node: \`${r.rejected.nodeMessage}\`` : r.hash && r.attribution ? `[${r.attribution.kind}](${ATLANTIC.explorer}/tx/${r.hash})` : "not sent"} | ${r.pass === null ? "-" : r.pass ? "yes" : "**NO**"} | ${eth(r.ledgerAfter.A.budget)} / ${eth(r.ledgerAfter.B.budget)} / ${eth(r.ledgerAfter.C.budget)} (block ${r.ledgerAfter.block}) |`),
  "",
  ...(flags.broadcast ? ["### What each case showed", "", ...results.map((r) => `- **${r.id}** ${r.note}`), ""] : ["### Guard reasons", "", ...results.filter((r) => r.guard?.reason).map((r) => `- **${r.id}** ${r.guard.reason}`), ""]),
  ...(included.length ? ["## Fee attribution", "", toMarkdown({ rows: included, totals }, { labels }), ""] : []),
  ...(invariants.length ? ["## Invariants", "", ...invariants.map((i) => `- ${i.ok ? "holds" : "**BROKEN**"}: ${i.text}`), ""] : []),
  ...(flags.broadcast ? [`## Final snapshot (block ${after.block})`, "", accountTable(after), "", `Sponsor vault locked: ${after.sponsor.locked === null ? "?" : formatEther(after.sponsor.locked)} PHRS`, ""] : []),
].join("\n");

mkdirSync(flags.out, { recursive: true });
const stem = `${flags.out}/${flags.name ?? (flags.broadcast ? "run" : "dry-run")}`;
writeFileSync(`${stem}.md`, md + "\n");
writeFileSync(`${stem}.json`, jsonSafe({ sponsor: SPONSOR, target: TARGET, accounts: addr, before, after, results, invariants }) + "\n");
console.log(`\nwrote ${stem}.md and ${stem}.json`);
if (broken.length) console.log(`BROKEN invariants:\n${broken.map((i) => "  " + i.text).join("\n")}`);
process.exitCode = failed.length || broken.length ? 2 : 0;
