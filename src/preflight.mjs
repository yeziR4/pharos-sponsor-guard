// Preflight guard for sponsored (0x53) transactions.
//
// It walks the same ladder the node walks - encoding, sender, fees, intrinsic gas, vault
// funding, payer authorisation, then the body - and stops a transaction that would either be
// refused or, worse, be accepted and then revert. That second case is the expensive one: the
// sponsor has already said yes, so its quota and its gas are spent on a call that did nothing.
//
// A preflight is a prediction made against the latest state. It cannot change the protocol
// rule that an included application revert still consumes sponsor quota and gas.

import { dataLength, getAddress } from "ethers";
import { ATLANTIC } from "./constants.mjs";
import { asRpc, decodeRevert, estimateSponsored, ethCall, simulateSponsored, simulateWillPay as askPayer, toQuantity } from "./rpc.mjs";
import { checkPayment, inspectPayer, quotaOf } from "./sponsor.mjs";
import { Tx53Error, calldataGas, intrinsicGas, normalize, recoverPayerEoa, willPayCalldata } from "./tx53.mjs";

export const Outcome = Object.freeze({
  SPONSORED_SUCCESS: "SPONSORED_SUCCESS", // payer pays, call succeeds
  SPONSORED_REVERT: "SPONSORED_REVERT", // payer pays and quota is consumed, call reverts
  NOT_SPONSORED: "NOT_SPONSORED", // refused; if it is included anyway the sender may be charged
});

export class PreflightError extends Error {
  constructor(report) {
    const first = report.checks.find((c) => c.status === "fail");
    super(`preflight blocked the transaction: ${first?.code ?? "unknown"} - ${first?.message ?? ""}`);
    this.name = "PreflightError";
    this.report = report;
  }
}

// Does this endpoint honour `payer` on eth_call? A node that does refuses a payer with no code
// and no signature; a node that ignores the field just runs the empty call. Asked once per client.
const nativeSupport = new WeakMap();
async function supportsSponsoredSimulation(rpc, sender) {
  if (!nativeSupport.has(rpc)) {
    let supported = false;
    try {
      await rpc.send("eth_call", [{ from: sender, to: sender, data: "0x", payer: "0x000000000000000000000000000000000000dEaD", payerData: "0x" }, "latest"]);
    } catch {
      supported = true;
    }
    nativeSupport.set(rpc, supported);
  }
  return nativeSupport.get(rpc);
}

async function estimate(rpc, call) {
  const params = { from: call.from, data: call.data ?? "0x" };
  if (call.to) params.to = call.to;
  if (call.value) params.value = toQuantity(call.value);
  return BigInt(await rpc.send("eth_estimateGas", [params]));
}

/**
 * @param rpcLike  RPC URL or object with send(method, params)
 * @param request  { from, to, data, value, payer, payerData, gasLimit?, maxFeePerGas?,
 *                   maxPriorityFeePerGas?, nonce?, chainId?, accessList? }
 *                 Leave gasLimit out and the guard sizes it for you.
 * @param options  { registry?, waterLevel?, gasMargin = 1.2, oversizeFactor = 1.5 }
 */
export async function preflight(rpcLike, request, options = {}) {
  const rpc = asRpc(rpcLike);
  const { gasMargin = 1.2, oversizeFactor = 1.5, waterLevel = null } = options;
  const checks = [];
  const add = (id, status, code, message, data) => checks.push({ id, status, code, message, ...(data ? { data } : {}) });
  const finish = (extra = {}) => {
    const failed = checks.filter((c) => c.status === "fail");
    const bodyOnly = failed.length > 0 && failed.every((c) => c.id.startsWith("body.") || c.code === "GAS_UNDERSIZED");
    const outcome = failed.length === 0 ? Outcome.SPONSORED_SUCCESS : bodyOnly ? Outcome.SPONSORED_REVERT : Outcome.NOT_SPONSORED;
    return { ok: failed.length === 0, verdict: failed.length === 0 ? "SEND" : "BLOCK", outcome, checks, ...extra };
  };

  if (!request.from) throw new TypeError("request.from is required");
  const sender = getAddress(request.from);

  // Chain context, read once so every check sees the same block.
  const [chainIdHex, head] = await Promise.all([rpc.send("eth_chainId", []), rpc.send("eth_getBlockByNumber", ["latest", false])]);
  const block = head.number;
  const baseFee = BigInt(head.baseFeePerGas ?? 0);
  const pendingNonce = BigInt(await rpc.send("eth_getTransactionCount", [sender, "pending"]));

  // 1. Encoding. Size the gas limit later if the caller left it out.
  const autoGas = request.gasLimit === undefined || request.gasLimit === null;
  let tx;
  try {
    tx = normalize({
      ...request,
      chainId: request.chainId ?? BigInt(chainIdHex),
      nonce: request.nonce ?? pendingNonce,
      maxFeePerGas: request.maxFeePerGas ?? baseFee,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas ?? 0n,
      gasLimit: autoGas ? 1_000_000n : request.gasLimit,
    });
    add("encoding", "pass", "OK", "fields fit the 14-field 0x53 layout");
  } catch (e) {
    if (!(e instanceof Tx53Error)) throw e;
    add("encoding", "fail", e.code, e.message);
    return finish({ sender });
  }
  if (tx.chainId !== BigInt(chainIdHex)) add("encoding.chain", "fail", "WRONG_CHAIN", `chainId ${tx.chainId} does not match the node (${BigInt(chainIdHex)})`);

  // 2. Sender: must exist on-chain ("activated"), use the next nonce, and afford `value`.
  let account;
  let accountKnown = true;
  try {
    account = await rpc.send("eth_getAccount", [sender, block]);
  } catch {
    accountKnown = false;
  }
  const balance = BigInt(await rpc.send("eth_getBalance", [sender, block]));
  if (accountKnown && account === null) {
    add("sender.activation", "fail", "SENDER_NOT_ACTIVATED", "sender has never appeared on-chain; the node answers INVALID_ACCOUNT_ADDRESS. Activate it once with any inbound transfer.");
  } else if (!accountKnown && pendingNonce === 0n && balance === 0n) {
    add("sender.activation", "warn", "ACTIVATION_UNKNOWN", "this RPC has no eth_getAccount; nonce and balance are both zero, so the sender is probably not activated");
  } else {
    add("sender.activation", "pass", "OK", "sender account exists on-chain");
  }
  if (tx.nonce !== pendingNonce) {
    add("sender.nonce", "fail", "NONCE_MISMATCH", `nonce ${tx.nonce} is not the sender's next nonce (${pendingNonce})`, { expected: pendingNonce });
  } else add("sender.nonce", "pass", "OK", `nonce ${tx.nonce}`);
  if (balance < tx.value) {
    add("sender.value", "fail", "INSUFFICIENT_VALUE", `sender holds ${balance} wei but the call transfers ${tx.value}; the sponsor pays gas, never value`);
  } else add("sender.value", "pass", "OK", tx.value === 0n ? "no value transferred" : `sender can cover value ${tx.value}`);

  // 3. Payer and its vault.
  const payer = await inspectPayer(rpc, tx.payer, { registry: options.registry, block });
  const vault = payer.vault;
  if (!vault) {
    add("vault.funding", "fail", "VAULT_UNREADABLE", `could not read the payer's vault from registry ${payer.registry}`);
  } else {
    if (vault.locked === 0n) add("vault.funding", "fail", "VAULT_EMPTY", "payer has no locked balance in the SponsorRegistry");
    else if (waterLevel !== null && vault.locked < BigInt(waterLevel)) {
      add("vault.funding", "fail", "VAULT_BELOW_WATER_LEVEL", `locked ${vault.locked} is below the water level ${waterLevel}`);
    } else {
      add("vault.funding", waterLevel === null ? "info" : "pass", "OK", `vault holds ${vault.locked} wei locked` + (waterLevel === null ? " (water level not supplied, not checked)" : ""), { locked: vault.locked });
    }
    if (vault.withdrawalPending) add("vault.withdrawal", "fail", "VAULT_WITHDRAWAL_PENDING", "payer has a pending withdrawal; sponsorship is suspended until it is claimed");
    if (vault.maxGasPrice !== null && tx.maxFeePerGas > vault.maxGasPrice) {
      add("fees.vaultCap", "fail", "FEE_ABOVE_VAULT_CAP", `maxFeePerGas ${tx.maxFeePerGas} exceeds the vault's max gas price ${vault.maxGasPrice}`);
    }
  }

  // 4. Fees against the block.
  if (tx.maxFeePerGas < baseFee) {
    add("fees.baseFee", "fail", "FEE_BELOW_BASE_FEE", `maxFeePerGas ${tx.maxFeePerGas} is below the base fee ${baseFee}`);
  } else if (tx.maxFeePerGas > baseFee * 2n && baseFee > 0n) {
    add("fees.baseFee", "warn", "FEE_OVERPRICED", `maxFeePerGas is ${(Number(tx.maxFeePerGas) / Number(baseFee)).toFixed(1)}x the base fee; sponsors that reserve quota on gasLimit x maxFeePerGas will burn quota that much faster`);
  } else add("fees.baseFee", "pass", "OK", `maxFeePerGas ${tx.maxFeePerGas} covers base fee ${baseFee}`);

  // 5. Payer authorisation.
  let willPayGas = 0n;
  if (!payer.isContract) {
    const recovered = dataLength(tx.payerData) === 65 ? recoverPayerEoa(tx, sender) : null;
    if (recovered && recovered.toLowerCase() === tx.payer.toLowerCase()) add("payer.authorization", "pass", "OK", "payer_data is a valid EOA payer signature");
    else add("payer.authorization", "fail", "PAYER_SIGNATURE_INVALID", "payer has no code, so payer_data must be its 65-byte signature over the payer digest");
  }
  // Simulated at the price the transaction will run at; see simulateWillPay in rpc.mjs.
  const runPrice = tx.maxFeePerGas < baseFee ? tx.maxFeePerGas : baseFee + (tx.maxPriorityFeePerGas < tx.maxFeePerGas - baseFee ? tx.maxPriorityFeePerGas : tx.maxFeePerGas - baseFee);
  const simulateWillPay = async (candidate) => {
    const data = willPayCalldata(candidate, sender);
    return { ...(await askPayer(rpc, { sender, payer: candidate.payer, data, gasPrice: runPrice }, block)), data };
  };

  // 6. Body: would the call itself succeed if the sponsor said yes?
  let bodyGas = null;
  let bodyReverted = false;
  try {
    await ethCall(rpc, { from: sender, to: tx.to ?? undefined, data: tx.data, value: tx.value }, block);
    try {
      const est = await estimate(rpc, { from: sender, to: tx.to, data: tx.data, value: tx.value });
      const plainIntrinsic = 21000n + calldataGas(tx.data) + (tx.to === null ? 32000n : 0n);
      bodyGas = est > plainIntrinsic ? est - plainIntrinsic : 0n;
    } catch {
      bodyGas = null;
    }
    add("body.simulation", "pass", "OK", "the call succeeds against the latest state");
  } catch (e) {
    bodyReverted = true;
    add("body.simulation", "fail", "BODY_WOULD_REVERT", `the call reverts: ${decodeRevert(e.data)}. If the sponsor accepts it, quota and gas are spent on a failed call.`, { revert: e.data ?? null });
  }

  // 7. Gas sizing. Needed = intrinsic + willPay execution + body execution.
  const intrinsic = intrinsicGas(tx);
  if (payer.isContract) {
    // Sized from an unpriced estimate so that a refusal on quota still yields a gas figure.
    const data = willPayCalldata(tx, sender);
    try {
      const est = await estimate(rpc, { from: sender, to: tx.payer, data });
      const callIntrinsic = 21000n + calldataGas(data);
      willPayGas = est > callIntrinsic ? est - callIntrinsic : 0n;
    } catch {
      willPayGas = 0n;
    }
  }
  const summed = bodyGas === null ? null : intrinsic + willPayGas + bodyGas;
  // Where the node can estimate the sponsored transaction as a whole, that figure wins: it is
  // measured, not summed. The ceiling keeps a gas-capped sponsor from declining the estimate.
  const gasCap = payer.policy?.maxGasLimitPerTx ?? null;
  const native = payer.isContract && (await supportsSponsoredSimulation(rpc, sender));
  let measured = null;
  if (native && !bodyReverted) {
    const ceiling = gasCap ?? (summed !== null ? summed * 3n : 1_000_000n);
    measured = await estimateSponsored(rpc, tx, sender, ceiling, block);
  }
  const needed = measured ?? summed;
  let recommended = needed === null ? null : (needed * BigInt(Math.round(gasMargin * 100))) / 100n;
  if (recommended !== null && gasCap !== null && recommended > gasCap && needed <= gasCap) recommended = gasCap;
  if (autoGas && recommended !== null) tx = normalize({ ...tx, gasLimit: recommended });
  else if (autoGas && gasCap !== null && tx.gasLimit > gasCap) tx = normalize({ ...tx, gasLimit: gasCap }); // unsized placeholder must still fit the cap

  if (tx.gasLimit < intrinsic) {
    add("gas.intrinsic", "fail", "GAS_BELOW_INTRINSIC", `gasLimit ${tx.gasLimit} does not cover intrinsic gas ${intrinsic}`);
  } else if (needed !== null && !bodyReverted) {
    if (tx.gasLimit < needed) {
      add("gas.sizing", "fail", "GAS_UNDERSIZED", `gasLimit ${tx.gasLimit} is below the ${needed} gas this call needs; it would run out of gas after the sponsor has paid`, { needed, recommended });
    } else if (Number(tx.gasLimit) > Number(needed) * oversizeFactor) {
      add("gas.sizing", "warn", "GAS_OVERSIZED", `gasLimit ${tx.gasLimit} is ${(Number(tx.gasLimit) / Number(needed)).toFixed(1)}x the ${needed} gas needed. Sponsors reserve quota on gasLimit, not gasUsed, so the excess is quota spent on nothing. Suggested gasLimit: ${recommended}`, { needed, recommended });
    } else add("gas.sizing", "pass", "OK", `gasLimit ${tx.gasLimit} fits the ${needed} gas needed`, { needed, recommended });
  }

  // 8a. A sponsor that publishes its decision (ChallengeSponsor's checkPayment) names the rule.
  const policy = payer.flavour === "challenge" ? await checkPayment(rpc, tx.payer, tx, sender, block) : null;
  if (policy) {
    const p = payer.policy;
    const detail = {
      POLICY_WRONG_TARGET: `this call goes to ${tx.to}; the sponsor only pays for ${p.allowedTarget}`,
      POLICY_WRONG_SELECTOR: `selector ${tx.data.slice(0, 10)} is not the sponsored ${p.allowedSelector}`,
      POLICY_NONZERO_VALUE: `the call transfers ${tx.value} wei`,
      POLICY_GAS_LIMIT_TOO_HIGH: `gasLimit ${tx.gasLimit} is above the sponsor's cap of ${p.maxGasLimitPerTx}`,
      POLICY_INSUFFICIENT_BUDGET: `budget left ${policy.remainingWei} wei, this request reserves ${policy.reserveWei} wei (gasLimit x maxFeePerGas)`,
    }[policy.code];
    if (policy.approved) add("payer.policy", "pass", "OK", `checkPayment: Approved, reserving ${policy.reserveWei} of ${policy.remainingWei} wei budget`, { decision: policy.decision });
    else add("payer.policy", "fail", policy.code, `checkPayment: ${policy.decision}. ${detail ? detail + ". " : ""}Fix: ${policy.hint}.`, { decision: policy.decision, reserveWei: policy.reserveWei, remainingWei: policy.remainingWei });
  }

  // 8b. Ask the sponsor, with the final gas limit, exactly as the node will.
  if (payer.isContract) {
    const answer = await simulateWillPay(tx);
    if (answer.accepted && !answer.priced) add("payer.authorization", "warn", "WILLPAY_UNPRICED", "willPay returned true, but this endpoint only simulates without a gas price, where block.basefee reads 0; a sponsor that prices its reservation from the base fee says yes to everything there");
    else if (answer.accepted) add("payer.authorization", "pass", "OK", `willPay returned true for this exact context at ${runPrice} wei per gas`);
    else if (answer.reverted) add("payer.authorization", "fail", "WILLPAY_REVERTED", `willPay reverted: ${answer.reverted}`);
    else add("payer.authorization", "fail", "WILLPAY_REFUSED", `willPay did not return true (returned ${answer.returned}); the sponsor will not pay for this request`);
  }

  // 9. Quota, where the sponsor publishes it. A second opinion that does not depend on the
  //    endpoint being able to simulate willPay at the real gas price.
  // What the sponsor reserves differs by sponsor: the FaucetSponsor prices at the effective gas
  // price (base fee + priority fee, capped by maxFeePerGas), the others at maxFeePerGas.
  const reserve = tx.gasLimit * (payer.flavour === "faucet" ? runPrice : tx.maxFeePerGas);
  const quota = await quotaOf(rpc, payer, sender, block);
  const gasKnown = !autoGas || recommended !== null; // an unsized placeholder limit says nothing about quota
  if (quota && gasKnown) {
    const fresh = quota.currentPeriod === null || quota.period === quota.currentPeriod;
    if (fresh && quota.remaining < reserve) {
      const why = quota.granted === false ? "this sender was never granted a budget by the sponsor" : `only ${quota.remaining} wei of quota remains${quota.period === null ? "" : " this period"}`;
      add("quota", "fail", "QUOTA_EXHAUSTED", `sponsor reserves gasLimit x maxFeePerGas = ${reserve} wei but ${why}`, { remaining: quota.remaining, reserve });
    } else add("quota", "pass", "OK", fresh ? `quota remaining ${quota.remaining} wei covers the ${reserve} wei reservation` : "quota is from an earlier period and resets on use", { remaining: quota.remaining, reserve });
  }

  // 10. Cross-check: let the node run the whole sponsored frame. It answers with a bare revert
  //     whether the sponsor declined or the call failed, so it confirms the verdict, it does not
  //     replace the checks above. It also runs under the endpoint's own gas ceiling, so it can
  //     miss a refusal that only appears at a very large gasLimit.
  let nodeSimulation = null;
  if (native) {
    nodeSimulation = await simulateSponsored(rpc, tx, sender, block);
    const covered = checks.some((c) => c.status === "fail" && /^(payer|body|gas|quota|vault|fees)/.test(c.id));
    if (nodeSimulation.ok) {
      if (covered) add("node.simulation", "warn", "NODE_SIMULATION_DISAGREES", "the node's own sponsored simulation succeeds although a check above fails; trust the failing check and investigate before sending");
      else add("node.simulation", "pass", "OK", "the node's own sponsored simulation (willPay, then the call) succeeds");
    } else if (covered) {
      add("node.simulation", "info", "NODE_SIMULATION_AGREES", `the node's own sponsored simulation also fails (${nodeSimulation.revertData && nodeSimulation.revertData !== "0x" ? decodeRevert(nodeSimulation.revertData) : nodeSimulation.message})`);
    } else {
      add("node.simulation", "fail", "NODE_SIMULATION_FAILED", `every individual check passes but the node's sponsored simulation fails: ${nodeSimulation.message}`, { revert: nodeSimulation.revertData });
    }
  }

  return finish({
    sender,
    tx,
    block: BigInt(block),
    baseFee,
    payer: { address: payer.payer, flavour: payer.flavour, registry: payer.registry, vault, policy: payer.policy },
    policy,
    nodeSimulation,
    gas: { intrinsic, willPay: willPayGas, body: bodyGas, summed, measured, needed, recommended, cap: gasCap, limit: tx.gasLimit },
    cost: { quotaReserve: reserve, expectedSettlement: needed === null ? null : needed * baseFee },
    quota,
  });
}

/**
 * Explain a refusal by changing one field at a time and asking the sponsor again. Whatever
 * single change flips the answer to "yes" is the rule the original request broke.
 */
export async function explainRefusal(rpcLike, request, options = {}) {
  const rpc = asRpc(rpcLike);
  const sender = getAddress(request.from);
  const [chainIdHex, head] = await Promise.all([rpc.send("eth_chainId", []), rpc.send("eth_getBlockByNumber", ["latest", false])]);
  const baseFee = BigInt(head.baseFeePerGas ?? 0);
  const base = normalize({
    ...request,
    chainId: request.chainId ?? BigInt(chainIdHex),
    nonce: request.nonce ?? BigInt(await rpc.send("eth_getTransactionCount", [sender, "pending"])),
    maxFeePerGas: request.maxFeePerGas ?? baseFee,
    gasLimit: request.gasLimit ?? 100_000n,
  });
  const ask = async (candidate) =>
    (await askPayer(rpc, { sender, payer: candidate.payer, data: willPayCalldata(candidate, sender), gasPrice: baseFee }, head.number)).accepted;
  if (await ask(base)) return { accepted: true, causes: [], tried: [] };

  // A sponsor that publishes its decision does not need to be probed: ask it.
  const named = await checkPayment(rpc, base.payer, base, sender, head.number);
  if (named && !named.approved) {
    return { accepted: false, decision: named.decision, code: named.code, causes: [{ field: named.decision, meaning: named.hint, accepted: true }], gasCap: null, tried: [], summary: `${named.decision}: ${named.hint}` };
  }

  const variants = [
    ["payerData", "payer_data is not accepted (try an empty or freshly issued voucher)", { payerData: "0x" }],
    ["value", "the sponsor refuses calls that transfer value", { value: 0n }],
    ["data", "the calldata (function selector or arguments) is not permitted", { data: "0x" }],
    ["arguments", "the function is permitted but these arguments are not", { data: base.data.slice(0, 10) }],
    ["to", "the target contract is not permitted", { to: sender }],
    ["gasLimit", "the gas limit is above the sponsor's per-call cap", { gasLimit: intrinsicGas(base) + 30_000n }],
    ["maxFeePerGas", "the fee is above what the sponsor accepts", { maxFeePerGas: baseFee, maxPriorityFeePerGas: 0n }],
    ...(options.variants ?? []),
  ].filter(([, , change]) => Object.entries(change).some(([k, v]) => String(base[k]) !== String(v)));

  const tried = [];
  for (const [field, meaning, change] of variants) {
    tried.push({ field, meaning, change, accepted: await ask(normalize({ ...base, ...change })) });
  }
  const causes = tried.filter((t) => t.accepted);

  // If a smaller gas limit is accepted, bisect the sponsor's cap.
  let gasCap = null;
  if (causes.some((c) => c.field === "gasLimit")) {
    let lo = intrinsicGas(base) + 30_000n;
    let hi = base.gasLimit;
    while (hi - lo > 1000n) {
      const mid = (lo + hi) / 2n;
      if (await ask(normalize({ ...base, gasLimit: mid }))) lo = mid;
      else hi = mid;
    }
    gasCap = lo;
  }
  return {
    accepted: false,
    causes,
    gasCap,
    tried,
    summary: causes.length
      ? causes.map((c) => c.meaning).join("; ")
      : "no single change makes this request acceptable: the sender is most likely not authorised by this sponsor, or has no quota left",
  };
}

export { ATLANTIC };
