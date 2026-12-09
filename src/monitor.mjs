// Sponsor pool monitor: how much is locked, how fast it is being spent, and how long it lasts.

import { asRpc, toQuantity } from "./rpc.mjs";
import { inspectPayer, vaultOf } from "./sponsor.mjs";

/**
 * Snapshot a payer's vault and estimate its burn rate from the change over `lookbackBlocks`.
 * `minLocked` and `waterLevel` are thresholds in wei; crossing either raises an alert.
 */
export async function poolStatus(rpcLike, payer, { registry, lookbackBlocks = 5000n, minLocked = null, waterLevel = null } = {}) {
  const rpc = asRpc(rpcLike);
  const head = await rpc.send("eth_getBlockByNumber", ["latest", false]);
  const now = BigInt(head.number);
  const info = await inspectPayer(rpc, payer, { registry, block: head.number });
  const alerts = [];
  if (!info.vault) return { payer: info.payer, block: now, vault: null, alerts: ["VAULT_UNREADABLE"] };

  let burn = null;
  const then = now > BigInt(lookbackBlocks) ? now - BigInt(lookbackBlocks) : 0n;
  try {
    const [past, pastBlock] = await Promise.all([
      vaultOf(rpc, info.payer, { registry: info.registry, block: toQuantity(then) }),
      rpc.send("eth_getBlockByNumber", [toQuantity(then), false]),
    ]);
    const seconds = BigInt(head.timestamp) - BigInt(pastBlock.timestamp);
    if (past && seconds > 0n) {
      const spent = past.locked - info.vault.locked; // negative if the pool was topped up
      const perHour = spent > 0n ? (spent * 3600n) / seconds : 0n;
      burn = { fromBlock: then, seconds, spent, perHour, runwayHours: perHour > 0n ? Number(info.vault.locked / perHour) : null };
    }
  } catch {
    /* historical state unavailable on this endpoint: report the level without a burn rate */
  }

  const floor = waterLevel !== null ? BigInt(waterLevel) : null;
  if (info.vault.locked === 0n) alerts.push("VAULT_EMPTY");
  if (info.vault.withdrawalPending) alerts.push("WITHDRAWAL_PENDING");
  if (floor !== null && info.vault.locked < floor) alerts.push("BELOW_WATER_LEVEL");
  if (minLocked !== null && info.vault.locked < BigInt(minLocked)) alerts.push("BELOW_THRESHOLD");
  if (burn?.runwayHours !== null && burn?.runwayHours !== undefined && burn.runwayHours < 24) alerts.push("RUNWAY_UNDER_24H");

  return {
    payer: info.payer,
    flavour: info.flavour,
    registry: info.registry,
    block: now,
    vault: info.vault,
    headroom: floor !== null ? info.vault.locked - floor : null,
    burn,
    alerts,
  };
}

/** Poll poolStatus and call onStatus each time. Returns a function that stops the watch. */
export function watchPool(rpcLike, payer, { intervalMs = 30_000, onStatus, ...options } = {}) {
  let stopped = false;
  (async () => {
    while (!stopped) {
      try {
        onStatus?.(await poolStatus(rpcLike, payer, options));
      } catch (e) {
        onStatus?.({ payer, error: e.message, alerts: ["RPC_ERROR"] });
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  return () => {
    stopped = true;
  };
}
