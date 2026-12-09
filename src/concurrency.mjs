// Concurrency check: several senders compete for a sponsor pool that has one slot left.
// The claim to verify is "at most one request is approved", and the evidence is the order the
// transactions actually executed in, read back from confirmed receipts - not the order they
// were submitted in, which says nothing about execution.

import { Kind, Paid, attributeTx } from "./attribution.mjs";
import { asRpc, explainNodeError } from "./rpc.mjs";
import { waitForReceipt } from "./send.mjs";

/** Sort outcomes into execution order: by block, then by position in the block. */
export function reconstructOrder(outcomes) {
  const included = outcomes.filter((o) => o.attribution && o.attribution.kind !== Kind.NOT_INCLUDED);
  const rest = outcomes.filter((o) => !included.includes(o));
  included.sort((a, b) => (a.attribution.block === b.attribution.block ? Number(a.attribution.index - b.attribution.index) : Number(a.attribution.block - b.attribution.block)));
  return [...included.map((o, i) => ({ ...o, position: i + 1 })), ...rest.map((o) => ({ ...o, position: null }))];
}

/** With one slot left, the sponsor may pay for at most one of the requests. */
export function judgeSingleSlot(ordered) {
  const paid = ordered.filter((o) => o.attribution?.paidBy === Paid.PAYER);
  const sameBlock = new Set(ordered.filter((o) => o.position !== null).map((o) => o.attribution.block)).size <= 1;
  return {
    ok: paid.length <= 1,
    approved: paid.length,
    winner: paid[0]?.label ?? null,
    sameBlock,
    summary: ordered.map((o) => `${o.position ?? "-"}. ${o.label}: ${o.rejected ? `refused by node (${o.rejected.code})` : o.attribution ? `${o.attribution.kind} in block ${o.attribution.block ?? "-"} index ${o.attribution.index ?? "-"}` : "no receipt"}`),
  };
}

/**
 * Broadcast already-signed transactions at the same moment, wait for each, attribute each,
 * and return them in execution order. `entries` is [{ label, raw, hash }].
 */
export async function raceSponsored(rpcLike, entries, { registry, timeoutMs = 60_000 } = {}) {
  const rpc = asRpc(rpcLike);
  const sent = await Promise.all(
    entries.map(async (e) => {
      try {
        await rpc.send("eth_sendRawTransaction", [e.raw]);
        return { ...e };
      } catch (err) {
        return { ...e, rejected: explainNodeError(err) };
      }
    }),
  );
  const outcomes = [];
  for (const s of sent) {
    if (s.rejected) { outcomes.push(s); continue; }
    const receipt = await waitForReceipt(rpc, s.hash, { timeoutMs });
    outcomes.push({ ...s, attribution: receipt ? await attributeTx(rpc, s.hash, { registry }) : { hash: s.hash, kind: Kind.NOT_INCLUDED, paidBy: Paid.NOBODY } });
  }
  const ordered = reconstructOrder(outcomes);
  return { ordered, verdict: judgeSingleSlot(ordered) };
}
