// Fee attribution: for a confirmed transaction, establish who actually paid, from evidence a
// reviewer can re-check - the sender's balance either side of the block, the receipt, and the
// payer's SponsorRegistry vault settlement for that block.
//
// Two different numbers move when a sponsored transaction lands, and they are easy to confuse:
//   settlement  = gasUsed x effectiveGasPrice, debited from the payer's vault at block level
//   quota       = whatever the sponsor contract reserves inside willPay, before the body runs:
//                 gasLimit x maxFeePerGas on the ChallengeSponsor, gasLimit x effective price on
//                 the FaucetSponsor. Either way it is the gas limit that is charged, not gas used.

import { getAddress } from "ethers";
import { ATLANTIC, WILL_PAY_SELECTOR } from "./constants.mjs";
import { asRpc, toQuantity } from "./rpc.mjs";
import { authorizationLogs, inspectPayer, quotaOf, vaultOf } from "./sponsor.mjs";

export const Paid = Object.freeze({ PAYER: "PAYER", SENDER: "SENDER", NOBODY: "NOBODY", UNDETERMINED: "UNDETERMINED" });

export const Kind = Object.freeze({
  SPONSORED_SUCCESS: "SPONSORED_SUCCESS",
  SPONSORED_REVERT: "SPONSORED_REVERT", // accepted by the sponsor, body reverted: payer still pays
  REJECTED_SENDER_CHARGED: "REJECTED_SENDER_CHARGED", // 0x53 included but the sender carried the fee
  SELF_PAID: "SELF_PAID", // ordinary transaction
  SELF_PAID_WILLPAY: "SELF_PAID_WILLPAY", // ordinary transaction that calls willPay directly
  NOT_INCLUDED: "NOT_INCLUDED", // never mined: no receipt, no fee, no nonce change
  UNDETERMINED: "UNDETERMINED",
});

const big = (v) => (v === null || v === undefined ? null : BigInt(v));
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

async function blockReceipts(rpc, block, txs) {
  try {
    const all = await rpc.send("eth_getBlockReceipts", [block]);
    if (Array.isArray(all)) return new Map(all.map((r) => [r.transactionHash, r]));
  } catch {
    /* not every endpoint serves eth_getBlockReceipts */
  }
  const out = new Map();
  for (const t of txs) out.set(t.hash, await rpc.send("eth_getTransactionReceipt", [t.hash]));
  return out;
}

/** Attribute one transaction. Returns a plain object with every figure used to decide. */
export async function attributeTx(rpcLike, hash, { registry } = {}) {
  const rpc = asRpc(rpcLike);
  const [tx, receipt] = await Promise.all([
    rpc.send("eth_getTransactionByHash", [hash]),
    rpc.send("eth_getTransactionReceipt", [hash]),
  ]);
  if (!tx || !receipt) {
    return { hash, kind: Kind.NOT_INCLUDED, paidBy: Paid.NOBODY, note: "no confirmed receipt: the transaction committed no fee, no state and no nonce change" };
  }
  const n = BigInt(receipt.blockNumber);
  const at = toQuantity(n);
  const before = toQuantity(n - 1n);
  const sender = getAddress(tx.from);
  const sponsored = tx.type === "0x53";
  const payer = sponsored ? getAddress(tx.payer) : null;
  const status = BigInt(receipt.status) === 1n;
  const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  const value = BigInt(tx.value ?? 0);
  // Value only leaves the sender if the body succeeded and it was not a self-transfer.
  const valueMoved = status && !same(tx.to, sender) ? value : 0n;

  const block = await rpc.send("eth_getBlockByNumber", [at, true]);
  const [senderBefore, senderAfter] = await Promise.all([
    rpc.send("eth_getBalance", [sender, before]).then(big),
    rpc.send("eth_getBalance", [sender, at]).then(big),
  ]);
  const senderDelta = senderBefore - senderAfter; // positive = sender lost funds

  // Other activity touching the sender in the same block makes a balance diff ambiguous.
  const others = block.transactions.filter((t) => t.hash !== tx.hash && (same(t.from, sender) || same(t.to, sender)));

  let paidBy = Paid.UNDETERMINED;
  if (senderDelta === valueMoved) paidBy = sponsored ? Paid.PAYER : Paid.UNDETERMINED;
  else if (senderDelta === valueMoved + fee) paidBy = Paid.SENDER;
  const confounded = others.length > 0;

  // Vault settlement for the whole block: the registry debits each payer once per block.
  let settlement = null;
  if (sponsored) {
    const reg = registry ?? ATLANTIC.sponsorRegistry;
    const [vBefore, vAfter] = await Promise.all([
      vaultOf(rpc, payer, { registry: reg, block: before }),
      vaultOf(rpc, payer, { registry: reg, block: at }),
    ]);
    const mine = block.transactions.filter((t) => t.type === "0x53" && same(t.payer, payer));
    const receipts = mine.length === 1 ? new Map([[tx.hash, receipt]]) : await blockReceipts(rpc, at, mine);
    let owed = 0n;
    for (const t of mine) {
      const r = receipts.get(t.hash);
      if (r) owed += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
    }
    const registryWrites = block.transactions.filter((t) => same(t.to, reg)).length;
    const debited = vBefore && vAfter ? vBefore.locked - vAfter.locked : null;
    settlement = {
      registry: getAddress(reg),
      lockedBefore: vBefore?.locked ?? null,
      lockedAfter: vAfter?.locked ?? null,
      debited,
      owedByPayerInBlock: owed,
      sponsoredTxsInBlock: mine.length,
      registryWritesInBlock: registryWrites,
      // Exact match is the proof. A top-up or withdrawal in the same block moves the vault too.
      reconciled: debited !== null && registryWrites === 0 && debited === (paidBy === Paid.SENDER ? owed - fee : owed),
    };
    // A declined request that was included is paid by its sender, so the vault owes nothing for it.
    if (paidBy === Paid.SENDER) settlement.owedByPayerInBlock = owed - fee;
    if (paidBy === Paid.UNDETERMINED && settlement.reconciled && owed > 0n) paidBy = Paid.PAYER;
  }

  // The sender's quota at the sponsor either side of the block, where the sponsor publishes it.
  // An approval moves it by the reservation; a decline leaves it exactly where it was.
  let budget = null;
  // A direct, self-paid call to willPay can move the caller's own quota too, so read it there as well.
  const directWillPay = !sponsored && tx.to && (tx.input ?? "").startsWith(WILL_PAY_SELECTOR);
  const quotaPayer = sponsored ? payer : directWillPay ? getAddress(tx.to) : null;
  if (quotaPayer) {
    try {
      const info = await inspectPayer(rpc, quotaPayer, { registry: registry ?? ATLANTIC.sponsorRegistry, block: at });
      const [qBefore, qAfter] = [await quotaOf(rpc, info, sender, before), await quotaOf(rpc, info, sender, at)];
      if (qBefore && qAfter) budget = { before: qBefore.remaining, after: qAfter.remaining, spent: qBefore.remaining - qAfter.remaining, blocks: [n - 1n, n], flavour: info.flavour };
    } catch {
      /* quota is corroboration, never the deciding evidence */
    }
  }

  const auth = quotaPayer ? authorizationLogs(receipt, quotaPayer) : [];
  const quotaCharged = auth.find((a) => a.quotaCharged !== undefined)?.quotaCharged ?? null;
  const quotaRemaining = auth.find((a) => a.quotaRemaining !== undefined)?.quotaRemaining ?? null;

  let kind = Kind.UNDETERMINED;
  if (!sponsored) {
    kind = (tx.input ?? "").startsWith(WILL_PAY_SELECTOR) ? Kind.SELF_PAID_WILLPAY : Kind.SELF_PAID;
    if (paidBy === Paid.UNDETERMINED && !confounded) paidBy = Paid.SENDER;
  } else if (paidBy === Paid.PAYER) kind = status ? Kind.SPONSORED_SUCCESS : Kind.SPONSORED_REVERT;
  else if (paidBy === Paid.SENDER) kind = Kind.REJECTED_SENDER_CHARGED;

  return {
    hash,
    kind,
    paidBy,
    block: n,
    index: BigInt(receipt.transactionIndex ?? 0),
    type: tx.type,
    status: status ? "success" : "reverted",
    sender,
    payer,
    receiptPayer: receipt.payer ? getAddress(receipt.payer) : null,
    to: tx.to ? getAddress(tx.to) : null,
    gasLimit: BigInt(tx.gas),
    gasUsed: BigInt(receipt.gasUsed),
    effectiveGasPrice: BigInt(receipt.effectiveGasPrice),
    maxFeePerGas: big(tx.maxFeePerGas ?? tx.gasPrice),
    fee,
    value,
    senderBalance: { before: senderBefore, after: senderAfter, delta: senderDelta },
    senderConfounded: confounded,
    settlement,
    quota: { charged: quotaCharged, remaining: quotaRemaining, reservedAtLimit: sponsored ? BigInt(tx.gas) * BigInt(tx.maxFeePerGas) : null, budget },
    // Sponsor approval, from the sponsor's own record: an authorisation log, or a budget that moved.
    sponsorApproved: !quotaPayer ? null : auth.some((a) => a.quotaCharged !== undefined) ? true : budget ? budget.spent > 0n : null,
    authorizationLogs: auth,
  };
}

/** Attribute a list of transactions and total the fees by who paid them. */
export async function reconcile(rpcLike, hashes, options = {}) {
  const rpc = asRpc(rpcLike);
  const rows = [];
  for (const h of hashes) rows.push(await attributeTx(rpc, h, options));
  const totals = {};
  for (const r of rows) {
    if (r.paidBy === Paid.NOBODY || r.paidBy === Paid.UNDETERMINED) continue;
    const who = r.paidBy === Paid.PAYER ? r.payer : r.sender;
    totals[who] ??= { fees: 0n, txs: 0, quotaCharged: 0n };
    totals[who].fees += r.fee;
    totals[who].txs += 1;
    if (r.quota?.charged) totals[who].quotaCharged += r.quota.charged;
  }
  return { rows, totals };
}

const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "-");
const wei = (v) => (v === null || v === undefined ? "-" : v.toString());

/** Render reconcile() output as a Markdown table, ready for a submission write-up. */
export function toMarkdown({ rows, totals }, { explorer = ATLANTIC.explorer, labels = {} } = {}) {
  const name = (a) => (a ? labels[a.toLowerCase()] ?? short(a) : "-");
  const lines = [
    "| # | tx | block | kind | paid by | gas used / limit | fee settled (wei) | quota charged (wei) | sender budget before → after (wei) | sender Δ (wei) | vault Δ (wei) | vault settlement |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  rows.forEach((r, i) => {
    if (r.kind === Kind.NOT_INCLUDED) {
      lines.push(`| ${i + 1} | \`${short(r.hash)}\` | - | ${r.kind} | nobody | - | 0 | 0 | - | 0 | 0 | n/a |`);
      return;
    }
    const who = r.paidBy === Paid.PAYER ? name(r.payer) : r.paidBy === Paid.SENDER ? name(r.sender) : r.paidBy;
    lines.push(
      `| ${i + 1} | [\`${short(r.hash)}\`](${explorer}/tx/${r.hash}) | ${r.block} | ${r.kind} | ${who} | ${r.gasUsed} / ${r.gasLimit} | ${r.fee} | ${wei(r.quota.charged)} | ${r.quota.budget ? `${r.quota.budget.before} → ${r.quota.budget.after}` : "-"} | ${-r.senderBalance.delta} | ${r.settlement?.debited !== null && r.settlement?.debited !== undefined ? -r.settlement.debited : "-"} | ${r.settlement ? (r.settlement.reconciled ? "exact" : "not exact (shared pool)") : "n/a"} |`,
    );
  });
  lines.push("", "| fee payer | txs paid for | fees paid (wei) | sender budget reserved in those txs (wei) |", "|---|---|---|---|");
  for (const [who, t] of Object.entries(totals)) lines.push(`| ${name(who)} | ${t.txs} | ${t.fees} | ${t.quotaCharged} |`);
  return lines.join("\n");
}
