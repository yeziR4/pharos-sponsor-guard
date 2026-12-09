// Offline tests for the ChallengeSponsor path: named decisions from checkPayment, whole-transaction
// gas sizing through the node's sponsored simulation, and budget evidence in attribution.
// The scripted sponsor below follows contracts/ChallengeSponsor.sol in the organisers' starter kit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, Interface, zeroPadValue } from "ethers";
import {
  CHALLENGE_SPONSOR_ABI, Kind, Outcome, QUOTA_RESERVED_TOPIC, REGISTRY_ABI, SPONSOR_ABI, attributeTx, authorizationLogs,
  checkPayment, explainRefusal, inspectPayer, preflight, quotaOf,
} from "../src/index.mjs";

const A = "0x59Ba6fE87eea8DBA9a876fA76c1aD6C8D37f80D3";
const C = "0x00000000000000000000000000000000000000C0";
const SPONSOR = "0xfa219F1493D5ee63cEbC266327E40F0A299D431B";
const REGISTRY = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";
const APP = "0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983";
const GWEI = 1_000_000_000n;
const RUN = "0xa444f5e9", PING = "0x5c36b186", ZERO_INPUT = "0xaf458c07";
const coder = AbiCoder.defaultAbiCoder();
const hex = (v) => "0x" + BigInt(v).toString(16);
const word = (v) => coder.encode(["uint256"], [v]);
const cs = new Interface(CHALLENGE_SPONSOR_ABI), sp = new Interface(SPONSOR_ABI), reg = new Interface(REGISTRY_ABI);
const run = (n) => RUN + word(n).slice(2);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const rpcError = (message, data) => Object.assign(new Error(message), { data, nodeMessage: message });

function chain(over = {}) {
  const c = { budgets: { [A.toLowerCase()]: 10n ** 16n }, cap: 300_000n, nativeSimulation: true, measuredGas: 44_564n, ...over };
  const budget = (who) => c.budgets[who.toLowerCase()] ?? 0n;
  // _evaluate() from the contract: [decision, reserveWei, availableWei]
  const evaluate = (ctx) => {
    const available = budget(ctx.sender);
    const call = ctx.calls[0];
    if (!same(call.to, APP)) return [5, 0n, available];
    if (call.value !== 0n) return [6, 0n, available];
    if (!call.data.startsWith(RUN)) return [7, 0n, available];
    if (ctx.gasLimit > c.cap) return [8, 0n, available];
    const reserve = ctx.gasLimit * ctx.maxFeePerGas;
    return available === 0n || available < reserve ? [9, reserve, available] : [0, reserve, available];
  };
  const body = (p0) => {
    if (!same(p0.to ?? "", APP)) return "0x";
    if ((p0.data ?? "0x") === run(0n)) throw rpcError("execution reverted", ZERO_INPUT);
    if (BigInt(p0.value ?? 0) !== 0n) throw rpcError("execution reverted", "0x");
    return word(1);
  };
  const asCtx = (p0) => ({ sender: p0.from, gasLimit: BigInt(p0.gas ?? 50_000_000), maxFeePerGas: BigInt(p0.maxFeePerGas ?? GWEI), calls: [{ to: p0.to, value: BigInt(p0.value ?? 0), data: p0.data ?? "0x" }] });
  const send = async (method, params) => {
    const [p0] = params;
    switch (method) {
      case "eth_chainId": return "0xa8231";
      case "eth_getBlockByNumber": return { number: "0x100", timestamp: "0x1", baseFeePerGas: hex(GWEI), transactions: c.blockTxs ?? [] };
      case "eth_getTransactionCount": return "0x4";
      case "eth_getAccount": return { nonce: "0x4", balance: "0x1" };
      case "eth_getBalance": return c.balanceAt ? hex(c.balanceAt(params[1])) : hex(10n ** 16n);
      case "eth_getCode": return same(p0, SPONSOR) ? "0x60" : "0x";
      case "eth_getTransactionByHash": return c.tx;
      case "eth_getTransactionReceipt": return c.receipt;
      case "eth_estimateGas": {
        if (p0.payer && c.nativeSimulation) {
          if (evaluate(asCtx(p0))[0] !== 0) throw rpcError("execution reverted", "0x");
          body(p0);
          return hex(c.measuredGas);
        }
        if ((p0.data ?? "0x").startsWith("0x1e0cf379")) return hex(21_000n + 16_747n + 2_000n);
        body(p0);
        return hex(21_000n + 7_818n + 600n);
      }
      case "eth_call": {
        const d = p0.data ?? "0x";
        if (p0.payer && c.nativeSimulation) {
          if (same(p0.payer, "0x000000000000000000000000000000000000dEaD")) throw rpcError("execution reverted", "0x");
          if (evaluate(asCtx(p0))[0] !== 0) throw rpcError("execution reverted", "0x");
          return body(p0);
        }
        if (same(p0.to ?? "", REGISTRY)) {
          if (d.startsWith(reg.getFunction("lockedBalanceOf").selector)) return word(410n * 10n ** 18n - (c.vaultDebitAt?.(params[1]) ?? 0n));
          if (d.startsWith(reg.getFunction("maxGasPriceOf").selector)) return word(20n * GWEI);
          if (d.startsWith(reg.getFunction("withdrawalOf").selector)) return coder.encode(["uint256", "uint256"], [0, 0]);
        }
        if (same(p0.to ?? "", SPONSOR)) {
          const is = (iface, name) => d.startsWith(iface.getFunction(name).selector);
          if (is(cs, "maxGasLimitPerTx")) return word(c.cap);
          if (is(cs, "allowedTarget")) return coder.encode(["address"], [APP]);
          if (is(cs, "allowedSelector")) return coder.encode(["bytes4"], [RUN]);
          if (is(cs, "paused")) return word(0);
          if (is(sp, "registry")) return coder.encode(["address"], [REGISTRY]);
          if (is(cs, "remainingBudgetWei")) {
            const [who] = cs.decodeFunctionData("remainingBudgetWei", d);
            return word(c.budgetAt ? c.budgetAt(who, params[1]) : budget(who));
          }
          if (is(cs, "granted")) return word(budget(cs.decodeFunctionData("granted", d)[0]) > 0n ? 1 : 0);
          if (is(cs, "checkPayment")) return coder.encode(["uint8", "uint256", "uint256"], evaluate(cs.decodeFunctionData("checkPayment", d)[0]));
          if (d.startsWith("0x1e0cf379")) {
            const [ctx] = sp.decodeFunctionData("willPay", d);
            return word(same(p0.from, ctx.sender) && evaluate(ctx)[0] === 0 ? 1 : 0);
          }
          throw rpcError("execution reverted");
        }
        return body(p0);
      }
      default: throw new Error("unscripted " + method);
    }
  };
  return { send };
}
const req = (extra = {}) => ({ from: A, to: APP, payer: SPONSOR, data: run(1n), ...extra });
const failed = (r) => r.checks.filter((c) => c.status === "fail").map((c) => c.code);

test("the sponsor is recognised from chain and its published policy is read", async () => {
  const rpc = chain();
  const info = await inspectPayer(rpc, SPONSOR);
  assert.equal(info.flavour, "challenge");
  assert.deepEqual(info.policy, { allowedTarget: APP, allowedSelector: RUN, maxGasLimitPerTx: 300_000n, paused: false });
  assert.equal((await quotaOf(rpc, info, A)).remaining, 10n ** 16n);
  assert.deepEqual({ ...(await quotaOf(rpc, info, C)) }, { remaining: 0n, granted: false, period: null, currentPeriod: null, unit: "wei" });
});

test("a valid call is sized from the node's whole-transaction estimate and reserves the minimum", async () => {
  const r = await preflight(chain(), req());
  assert.equal(r.verdict, "SEND");
  assert.equal(r.gas.measured, 44_564n);
  assert.equal(r.tx.gasLimit, 53_476n); // measured x 1.2
  assert.equal(r.cost.quotaReserve, 53_476n * GWEI);
  assert.equal(r.checks.find((c) => c.id === "payer.policy").data.decision, "Approved");
  assert.equal(r.checks.find((c) => c.id === "node.simulation").status, "pass");
});

test("each tampered field is refused with the sponsor's own named decision", async () => {
  const rpc = chain();
  for (const [change, code] of [
    [{ to: A }, "POLICY_WRONG_TARGET"],
    [{ data: PING }, "POLICY_WRONG_SELECTOR"],
    [{ value: 1n }, "POLICY_NONZERO_VALUE"],
    [{ gasLimit: 300_001n }, "POLICY_GAS_LIMIT_TOO_HIGH"],
    [{ from: C, payerData: coder.encode(["address", "uint256"], [A, 1n]) }, "POLICY_INSUFFICIENT_BUDGET"],
  ]) {
    const r = await preflight(rpc, req(change));
    assert.equal(r.verdict, "BLOCK", code);
    assert.equal(r.outcome, Outcome.NOT_SPONSORED, code);
    assert.ok(failed(r).includes(code), `${code} missing from ${failed(r)}`);
    assert.equal(r.checks.find((c) => c.id === "node.simulation").code, "NODE_SIMULATION_AGREES", code);
  }
  const why = await explainRefusal(rpc, req({ data: PING }));
  assert.equal(why.decision, "WrongSelector");
});

test("an application revert is predicted as approved-then-reverted, the costly case", async () => {
  const r = await preflight(chain(), req({ data: run(0n), gasLimit: 80_000n }));
  assert.equal(r.outcome, Outcome.SPONSORED_REVERT);
  assert.deepEqual(failed(r), ["BODY_WOULD_REVERT"]);
  assert.equal(r.checks.find((c) => c.id === "payer.policy").status, "pass"); // the sponsor would say yes
});

test("an oversized gas limit and an inflated fee both show up as budget burned for nothing", async () => {
  const kitDefaults = await preflight(chain(), req({ gasLimit: 150_000n, maxFeePerGas: 10n * GWEI }));
  assert.equal(kitDefaults.verdict, "SEND");
  const warned = kitDefaults.checks.filter((c) => c.status === "warn").map((c) => c.code);
  assert.deepEqual(warned.sort(), ["FEE_OVERPRICED", "GAS_OVERSIZED"]);
  const tight = await preflight(chain(), req());
  assert.equal(kitDefaults.cost.quotaReserve / tight.cost.quotaReserve, 28n); // 0.0015 vs 0.000053 PHRS per call
});

test("an endpoint that ignores `payer` falls back to summed gas and skips the cross-check", async () => {
  const r = await preflight(chain({ nativeSimulation: false }), req());
  assert.equal(r.verdict, "SEND");
  assert.equal(r.gas.measured, null);
  assert.equal(r.gas.needed, r.gas.summed);
  assert.equal(r.checks.find((c) => c.id === "node.simulation"), undefined);
});

test("checkPayment decodes to a decision, a code and the figures behind it", async () => {
  const tx = { chainId: 688689n, nonce: 4n, gasLimit: 60_000n, maxFeePerGas: GWEI, to: APP, data: run(1n), payer: SPONSOR };
  assert.deepEqual(await checkPayment(chain(), SPONSOR, tx, C), {
    approved: false, index: 9, decision: "InsufficientBudget", code: "POLICY_INSUFFICIENT_BUDGET",
    hint: "this sender's remaining budget is below gasLimit x maxFeePerGas (a sender that was never granted has zero)",
    reserveWei: 60_000n * GWEI, remainingWei: 0n,
  });
});

// Attribution fixtures: block 0x100, the sender's budget and balance either side of it.
function mined({ status, approved, senderPaid, gasUsed = 34_233n, gas = 150_000n }) {
  const hash = "0x" + "ab".repeat(32);
  const reserved = gas * 10n * GWEI;
  const fee = gasUsed * GWEI;
  const tx = { hash, from: A, to: APP, type: "0x53", payer: SPONSOR, gas: hex(gas), maxFeePerGas: hex(10n * GWEI), value: "0x0", input: run(1n) };
  const logs = approved ? [{ address: SPONSOR, topics: [QUOTA_RESERVED_TOPIC, zeroPadValue(A, 32), zeroPadValue("0x04", 32)], data: coder.encode(["uint256", "uint256"], [reserved, 10n ** 16n - reserved]) }] : [];
  const receipt = { transactionHash: hash, blockNumber: "0x100", transactionIndex: "0x0", status: status ? "0x1" : "0x0", gasUsed: hex(gasUsed), effectiveGasPrice: hex(GWEI), logs, payer: SPONSOR };
  const afterBlock = (tag) => BigInt(tag) >= 0x100n;
  return chain({
    tx, receipt, blockTxs: [tx],
    budgetAt: (who, tag) => (same(who, A) ? 10n ** 16n - (approved && afterBlock(tag) ? reserved : 0n) : 0n),
    balanceAt: (tag) => 10n ** 16n - (senderPaid && afterBlock(tag) ? fee : 0n),
    vaultDebitAt: (tag) => (!senderPaid && afterBlock(tag) ? fee : 0n),
  });
}

test("attribution: approved then reverted - sponsor pays the gas and the budget stays spent", async () => {
  const r = await attributeTx(mined({ status: false, approved: true, senderPaid: false }), "0x" + "ab".repeat(32));
  assert.equal(r.kind, Kind.SPONSORED_REVERT);
  assert.equal(r.sponsorApproved, true);
  assert.equal(r.senderBalance.delta, 0n);
  assert.equal(r.quota.charged, 1_500_000_000_000_000n); // gasLimit x maxFeePerGas, not gasUsed
  assert.deepEqual(r.quota.budget, { before: 10n ** 16n, after: 8_500_000_000_000_000n, spent: 1_500_000_000_000_000n, blocks: [0xffn, 0x100n], flavour: "challenge" });
  assert.equal(r.settlement.reconciled, true);
  assert.equal(r.fee, 34_233n * GWEI); // what the vault actually settled: 44x less than the budget charged
});

test("attribution: declined but included - the sender pays, budget and vault do not move", async () => {
  const r = await attributeTx(mined({ status: false, approved: false, senderPaid: true, gasUsed: 27_399n }), "0x" + "ab".repeat(32));
  assert.equal(r.kind, Kind.REJECTED_SENDER_CHARGED);
  assert.equal(r.sponsorApproved, false);
  assert.equal(r.senderBalance.delta, 27_399n * GWEI);
  assert.equal(r.quota.budget.spent, 0n);
  assert.equal(r.settlement.debited, 0n);
  assert.equal(r.settlement.reconciled, true);
});

test("the sponsor's QuotaReserved log decodes to the reservation and the remaining budget", () => {
  const receipt = { logs: [{ address: SPONSOR, topics: [QUOTA_RESERVED_TOPIC, zeroPadValue(A, 32), zeroPadValue("0x07", 32)], data: coder.encode(["uint256", "uint256"], [5n, 95n]) }] };
  assert.deepEqual(authorizationLogs(receipt, SPONSOR), [{ kind: "quota-reserved", sender: A, nonce: 7n, quotaCharged: 5n, quotaRemaining: 95n }]);
});
