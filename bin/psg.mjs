#!/usr/bin/env node
// psg - Pharos Sponsor Guard CLI. Read-only unless you run `send`.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Interface, formatEther, getAddress, parseEther } from "ethers";
import {
  ATLANTIC, Kind, addressOf, asRpc, createRpc, explainRefusal, guardedSend, inspectPayer, parseTx53,
  poolStatus, preflight, quotaOf, reconcile, toMarkdown,
} from "../src/index.mjs";

const HELP = `psg - preflight guard, fee attribution and pool monitor for Pharos 0x53 transactions

  psg status <address> [--payer <sponsor>]      activation, nonce, balance and sponsor quota
  psg pool <payer> [--watch <sec>] [--min <PHRS>] [--water-level <PHRS>]
  psg preflight  <call options>                 predict the outcome before broadcasting
  psg explain    <call options>                 find which field makes the sponsor refuse
  psg send       <call options> [--force]       preflight, sign, broadcast, attribute
  psg attribute <txHash...> [--md]              who paid, with balance and vault evidence
  psg decode <rawTx>                            decode a signed 0x53 transaction

call options
  --from <address>        sender (not needed for send)
  --to <address>          target contract
  --payer <address>       sponsor (default: Atlantic FaucetSponsor)
  --sig "<fn(types)>"     function signature, with --args a,b,c   (or --data 0x...)
  --value <PHRS>          value to transfer (default 0)
  --gas <limit>           gas limit (default: sized by the guard)
  --max-fee <gwei>        maxFeePerGas (default: current base fee)
  --payer-data 0x...      payer_data / voucher (default empty)

global
  --rpc <url>             default $PSG_RPC_URL or ${ATLANTIC.rpcUrl}
  --registry <address>    default: the sponsor's own registry()
  --json                  machine-readable output
  send reads the sender key from $PSG_PRIVATE_KEY (never from an argument).

exit codes: 0 ok, 2 blocked by the guard / alert raised, 1 error`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rpc: { type: "string" }, registry: { type: "string" }, json: { type: "boolean" }, md: { type: "boolean" },
    from: { type: "string" }, to: { type: "string" }, payer: { type: "string" }, sig: { type: "string" },
    args: { type: "string" }, data: { type: "string" }, value: { type: "string" }, gas: { type: "string" },
    "max-fee": { type: "string" }, "payer-data": { type: "string" }, force: { type: "boolean" },
    watch: { type: "string" }, min: { type: "string" }, "water-level": { type: "string" },
    labels: { type: "string" }, help: { type: "boolean", short: "h" },
  },
});
const [cmd, ...rest] = positionals;
const rpc = createRpc(o.rpc ?? process.env.PSG_RPC_URL ?? process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl);

const jsonSafe = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const phrs = (v) => (v === null || v === undefined ? "-" : `${formatEther(v)} PHRS`);
const mark = { pass: "ok  ", info: "info", warn: "WARN", fail: "FAIL" };

function callRequest(defaultFrom) {
  let data = o.data ?? "0x";
  if (o.sig) {
    const iface = new Interface([`function ${o.sig}`]);
    const fn = iface.fragments[0];
    const args = o.args === undefined || o.args === "" ? [] : o.args.split(",").map((a) => a.trim());
    data = iface.encodeFunctionData(fn, args);
  }
  const from = o.from ?? defaultFrom;
  if (!from) throw new Error("--from is required");
  return {
    from: getAddress(from),
    to: o.to ? getAddress(o.to) : null,
    payer: getAddress(o.payer ?? ATLANTIC.faucetSponsor),
    data,
    value: o.value ? parseEther(o.value) : 0n,
    gasLimit: o.gas ? BigInt(o.gas) : undefined,
    maxFeePerGas: o["max-fee"] ? BigInt(Math.round(Number(o["max-fee"]) * 1e9)) : undefined,
    payerData: o["payer-data"] ?? "0x",
  };
}

function printReport(r) {
  for (const c of r.checks) console.log(`  [${mark[c.status]}] ${c.id.padEnd(20)} ${c.message}`);
  if (r.gas) {
    console.log(`\n  gas      intrinsic ${r.gas.intrinsic} + willPay ${r.gas.willPay} + body ${r.gas.body ?? "?"} = ${r.gas.summed ?? "?"} summed${r.gas.measured ? `, ${r.gas.measured} measured by the node` : ""}; limit ${r.gas.limit}${r.gas.cap ? ` (sponsor cap ${r.gas.cap})` : ""}`);
    console.log(`  cost     quota reserved at limit ${phrs(r.cost.quotaReserve)}, expected settlement ${phrs(r.cost.expectedSettlement)}`);
  }
  console.log(`\n  verdict  ${r.verdict}  (predicted outcome: ${r.outcome})`);
}

async function main() {
  if (o.help || !cmd) return console.log(HELP);
  const opts = { registry: o.registry, waterLevel: o["water-level"] ? parseEther(o["water-level"]) : null };

  if (cmd === "status") {
    const address = getAddress(rest[0]);
    const payer = getAddress(o.payer ?? ATLANTIC.faucetSponsor);
    let account;
    try { account = await rpc.send("eth_getAccount", [address, "latest"]); } catch { account = undefined; }
    const [nonce, balance, info] = await Promise.all([
      rpc.send("eth_getTransactionCount", [address, "pending"]),
      rpc.send("eth_getBalance", [address, "latest"]),
      inspectPayer(rpc, payer, opts),
    ]);
    const quota = await quotaOf(rpc, info, address);
    const out = { address, activated: account === undefined ? null : account !== null, nonce: BigInt(nonce), balance: BigInt(balance), payer, flavour: info.flavour, quota };
    if (o.json) return console.log(jsonSafe(out));
    console.log(`address    ${address}`);
    console.log(`activated  ${out.activated === null ? "unknown (RPC has no eth_getAccount)" : out.activated ? "yes" : "NO - send it any transfer once, then it can run gasless"}`);
    console.log(`nonce      ${out.nonce}\nbalance    ${phrs(out.balance)}`);
    console.log(`sponsor    ${payer} (${info.flavour})`);
    const when = !quota ? "" : quota.period === null
      ? (quota.granted === false ? " (never granted: this sender has no budget)" : " (fixed budget, no resets)")
      : ` in period ${quota.period}${quota.currentPeriod !== null && quota.period !== quota.currentPeriod ? ` (stale; current period ${quota.currentPeriod})` : ""}`;
    console.log(`quota      ${quota ? `${phrs(quota.remaining)} remaining${when}` : "not published by this sponsor - use preflight"}`);
    if (info.policy) console.log(`policy     target ${info.policy.allowedTarget}  selector ${info.policy.allowedSelector}  gas cap ${info.policy.maxGasLimitPerTx}${info.policy.paused ? "  PAUSED" : ""}`);
    return;
  }

  if (cmd === "pool") {
    const payer = getAddress(rest[0] ?? ATLANTIC.challengeSponsor);
    const run = async () => {
      const s = await poolStatus(rpc, payer, { ...opts, minLocked: o.min ? parseEther(o.min) : null });
      if (o.json) console.log(jsonSafe(s));
      else {
        const b = s.burn;
        console.log(`[block ${s.block}] ${s.payer} (${s.flavour})  locked ${phrs(s.vault?.locked)}  maxGasPrice ${s.vault?.maxGasPrice ?? "-"} wei` +
          (b ? `  burn ${phrs(b.perHour)}/h  runway ${b.runwayHours === null ? "n/a" : b.runwayHours + " h"}` : "") +
          (s.alerts.length ? `  ALERT ${s.alerts.join(",")}` : ""));
      }
      return s;
    };
    if (!o.watch) { const s = await run(); process.exitCode = s.alerts.length ? 2 : 0; return; }
    for (;;) { await run(); await new Promise((r) => setTimeout(r, Number(o.watch) * 1000)); }
  }

  if (cmd === "preflight") {
    const r = await preflight(rpc, callRequest(), opts);
    if (o.json) console.log(jsonSafe(r)); else printReport(r);
    process.exitCode = r.ok ? 0 : 2;
    return;
  }

  if (cmd === "explain") {
    const r = await explainRefusal(rpc, callRequest());
    if (o.json) return console.log(jsonSafe(r));
    if (r.accepted) return console.log("The sponsor accepts this request as it stands.");
    console.log(`Refused. ${r.summary}`);
    if (r.decision) console.log(`  (named by the sponsor's own checkPayment)`);
    for (const t of r.tried) console.log(`  ${t.accepted ? "ACCEPTED" : "refused "} when ${t.field} is changed`);
    if (r.gasCap) console.log(`  sponsor gas cap is about ${r.gasCap}`);
    process.exitCode = 2;
    return;
  }

  if (cmd === "send") {
    const key = process.env.PSG_PRIVATE_KEY;
    if (!key) throw new Error("set PSG_PRIVATE_KEY to the sender's key (it is never read from arguments)");
    const out = await guardedSend(rpc, key, callRequest(addressOf(key)), { ...opts, force: !!o.force });
    if (o.json) return console.log(jsonSafe(out));
    printReport(out.report);
    if (out.rejected) { console.log(`\n  node refused: ${out.rejected.code} - ${out.rejected.hint}\n  (${out.rejected.nodeMessage})`); process.exitCode = 2; return; }
    console.log(`\n  tx       ${ATLANTIC.explorer}/tx/${out.hash}`);
    if (out.attribution) console.log(`  result   ${out.attribution.kind}, fee ${phrs(out.attribution.fee)} paid by ${out.attribution.paidBy}`);
    return;
  }

  if (cmd === "attribute") {
    if (!rest.length) throw new Error("give at least one transaction hash");
    const labels = o.labels ? JSON.parse(readFileSync(o.labels, "utf8")) : {};
    const result = await reconcile(rpc, rest, opts);
    if (o.json) return console.log(jsonSafe(result));
    if (o.md) return console.log(toMarkdown(result, { labels }));
    for (const r of result.rows) {
      if (r.kind === Kind.NOT_INCLUDED) { console.log(`${r.hash}\n  NOT_INCLUDED - ${r.note}\n`); continue; }
      console.log(`${r.hash}\n  ${r.kind}  (type ${r.type}, ${r.status}, block ${r.block})`);
      console.log(`  paid by      ${r.paidBy}${r.payer ? `  payer ${r.payer}` : ""}`);
      console.log(`  fee          ${r.gasUsed} gas x ${r.effectiveGasPrice} wei = ${phrs(r.fee)}  (limit ${r.gasLimit})`);
      console.log(`  sender       ${r.sender}  balance ${phrs(r.senderBalance.before)} -> ${phrs(r.senderBalance.after)}${r.senderConfounded ? "  (other activity in block)" : ""}`);
      if (r.settlement) console.log(`  vault        ${phrs(r.settlement.lockedBefore)} -> ${phrs(r.settlement.lockedAfter)}  debited ${phrs(r.settlement.debited)} vs owed ${phrs(r.settlement.owedByPayerInBlock)} over ${r.settlement.sponsoredTxsInBlock} tx  ${r.settlement.reconciled ? "RECONCILED" : "not exact"}`);
      if (r.quota?.charged !== null && r.quota?.charged !== undefined) console.log(`  quota        charged ${phrs(r.quota.charged)}, remaining ${phrs(r.quota.remaining)}  (settled only ${phrs(r.fee)})`);
      console.log();
    }
    return;
  }

  if (cmd === "decode") {
    const p = parseTx53(rest[0]);
    return console.log(jsonSafe(p));
  }

  console.error(`unknown command: ${cmd}\n\n${HELP}`);
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(`error: ${e.message}`);
  process.exitCode = 1;
});
