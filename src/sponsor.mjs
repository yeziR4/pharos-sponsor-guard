// Read-only views of a payer: its SponsorRegistry vault and, where the sponsor contract exposes
// one, the per-sender quota. Nothing here writes to the chain.

import { AbiCoder, Interface, getAddress } from "ethers";
import { ATLANTIC, CHALLENGE_DECISIONS, CHALLENGE_SPONSOR_ABI, REGISTRY_ABI, SPONSOR_ABI } from "./constants.mjs";
import { ethCall } from "./rpc.mjs";
import { paymentContext } from "./tx53.mjs";

const registryIface = new Interface(REGISTRY_ABI);
const sponsorIface = new Interface(SPONSOR_ABI);
const challengeIface = new Interface(CHALLENGE_SPONSOR_ABI);
export const QUOTA_RESERVED_TOPIC = challengeIface.getEvent("QuotaReserved").topicHash;
const coder = AbiCoder.defaultAbiCoder();

// FaucetSponsor emits this from willPay when it accepts: (sender, period, [n, charged, remaining]).
// The name is not published; the layout was read from Atlantic receipts.
export const FAUCET_ACCEPT_TOPIC = "0x7aeb3a6fc5527c1e9210b99d13a68b8456610b8d2d24aa64cf8ae060a911f372";

async function tryCall(rpc, to, iface, fn, args, block) {
  try {
    const out = await ethCall(rpc, { to, data: iface.encodeFunctionData(fn, args) }, block);
    if (!out || out === "0x") return null;
    return iface.decodeFunctionResult(fn, out);
  } catch {
    return null;
  }
}

/** Vault state of `payer` in the SponsorRegistry at `block`. */
export async function vaultOf(rpc, payer, { registry = ATLANTIC.sponsorRegistry, block = "latest" } = {}) {
  const [locked, maxGasPrice, withdrawal] = await Promise.all([
    tryCall(rpc, registry, registryIface, "lockedBalanceOf", [payer], block),
    tryCall(rpc, registry, registryIface, "maxGasPriceOf", [payer], block),
    tryCall(rpc, registry, registryIface, "withdrawalOf", [payer], block),
  ]);
  if (!locked) return null;
  return {
    registry: getAddress(registry),
    locked: locked[0],
    maxGasPrice: maxGasPrice ? maxGasPrice[0] : null,
    withdrawalPending: withdrawal ? withdrawal[0] : null,
    withdrawalUnlockTime: withdrawal ? withdrawal[1] : null,
  };
}

/**
 * Describe a payer: EOA or contract, which registry it points at, and which known sponsor
 * flavour it looks like. Detection is by probing read-only getters, so an unknown sponsor
 * simply comes back as flavour "unknown" and the generic checks still apply.
 */
export async function inspectPayer(rpc, payer, { registry, block = "latest" } = {}) {
  payer = getAddress(payer);
  const code = await rpc.send("eth_getCode", [payer, typeof block === "string" ? block : "0x" + block.toString(16)]);
  const isContract = code !== "0x";
  let flavour = isContract ? "unknown" : "eoa";
  let declaredRegistry = null;
  let policy = null; // published rules, when the sponsor exposes them (ChallengeSponsor does)
  if (isContract) {
    const [reg, faucet, targeted, gasCap] = await Promise.all([
      tryCall(rpc, payer, sponsorIface, "registry", [], block),
      tryCall(rpc, payer, sponsorIface, "currentPeriod", [], block),
      tryCall(rpc, payer, sponsorIface, "sponsoredTarget", [payer], block),
      tryCall(rpc, payer, challengeIface, "maxGasLimitPerTx", [], block),
    ]);
    declaredRegistry = reg ? reg[0] : null;
    if (faucet) flavour = "faucet";
    else if (gasCap) {
      const [target, selector, paused] = await Promise.all([
        tryCall(rpc, payer, challengeIface, "allowedTarget", [], block),
        tryCall(rpc, payer, challengeIface, "allowedSelector", [], block),
        tryCall(rpc, payer, challengeIface, "paused", [], block),
      ]);
      if (target && selector) {
        flavour = "challenge";
        policy = { allowedTarget: getAddress(target[0]), allowedSelector: selector[0], maxGasLimitPerTx: gasCap[0], paused: paused ? paused[0] : null };
      }
    } else if (targeted) flavour = "targeted";
  }
  const effectiveRegistry = registry ?? declaredRegistry ?? ATLANTIC.sponsorRegistry;
  const vault = await vaultOf(rpc, payer, { registry: effectiveRegistry, block });
  return { payer, isContract, flavour, registry: getAddress(effectiveRegistry), vault, policy };
}

/**
 * Per-sender quota, when the sponsor publishes it. Returns null for sponsors whose quota is
 * not readable; callers must then fall back to the willPay simulation alone.
 */
export async function quotaOf(rpc, payerInfo, sender, block = "latest") {
  if (payerInfo.flavour === "challenge") {
    const [remaining, granted] = await Promise.all([
      tryCall(rpc, payerInfo.payer, challengeIface, "remainingBudgetWei", [sender], block),
      tryCall(rpc, payerInfo.payer, challengeIface, "granted", [sender], block),
    ]);
    if (!remaining) return null;
    // A fixed budget: no periods, no resets. `granted` false means the sender was never given one.
    return { remaining: remaining[0], granted: granted ? granted[0] : null, period: null, currentPeriod: null, unit: "wei" };
  }
  if (payerInfo.flavour !== "faucet") return null;
  const [allowance, period] = await Promise.all([
    tryCall(rpc, payerInfo.payer, sponsorIface, "allowanceOf", [sender], block),
    tryCall(rpc, payerInfo.payer, sponsorIface, "currentPeriod", [], block),
  ]);
  if (!allowance) return null;
  return { remaining: allowance[0], period: allowance[1], currentPeriod: period ? period[0] : null, unit: "wei" };
}

/**
 * Ask a ChallengeSponsor-style contract for its named decision on this exact transaction.
 * checkPayment is the sponsor's own read-only twin of willPay, so the answer is the rule that
 * would decline the request, not an inference. Returns null if the sponsor has no checkPayment.
 */
export async function checkPayment(rpc, payer, tx, sender, block = "latest") {
  const out = await tryCall(rpc, payer, challengeIface, "checkPayment", [paymentContext(tx, sender)], block);
  if (!out) return null;
  const index = Number(out[0]);
  const known = CHALLENGE_DECISIONS[index] ?? { name: `Decision(${index})`, code: "POLICY_DECLINED", hint: "the sponsor declined with a decision this toolkit does not know" };
  return { approved: index === 0, index, decision: known.name, code: known.code, hint: known.hint, reserveWei: out[1], remainingWei: out[2] };
}

/** Decode the sponsor's own accounting from the logs it emitted while authorising a tx. */
export function authorizationLogs(receipt, payer) {
  const mine = (receipt.logs ?? []).filter((l) => l.address.toLowerCase() === payer.toLowerCase());
  return mine.map((l) => {
    if (l.topics[0] === FAUCET_ACCEPT_TOPIC && l.topics.length === 3) {
      const [, charged, remaining] = coder.decode(["uint256", "uint256", "uint256"], l.data);
      return { kind: "faucet-accept", sender: getAddress("0x" + l.topics[1].slice(26)), period: BigInt(l.topics[2]), quotaCharged: charged, quotaRemaining: remaining };
    }
    if (l.topics[0] === QUOTA_RESERVED_TOPIC && l.topics.length === 3) {
      const [reserved, remaining] = coder.decode(["uint256", "uint256"], l.data);
      return { kind: "quota-reserved", sender: getAddress("0x" + l.topics[1].slice(26)), nonce: BigInt(l.topics[2]), quotaCharged: reserved, quotaRemaining: remaining };
    }
    return { kind: "unknown", topic0: l.topics[0], data: l.data };
  });
}
