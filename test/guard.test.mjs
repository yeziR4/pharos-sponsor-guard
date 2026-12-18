// Offline tests: the guard and the attribution engine run against a scripted RPC double.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, Interface } from "ethers";
import { Kind, Outcome, Paid, REGISTRY_ABI, SPONSOR_ABI, attributeTx, explainRefusal, preflight } from "../src/index.mjs";

const SENDER = "0x59Ba6fE87eea8DBA9a876fA76c1aD6C8D37f80D3";
const PAYER = "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356";
const REGISTRY = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";
const TARGET = "0x00000000000000000000000000000000000000AA";
const GWEI = 1_000_000_000n;
const hex = (v) => "0x" + BigInt(v).toString(16);
const word = (v) => AbiCoder.defaultAbiCoder().encode(["uint256"], [v]);
const reg = new Interface(REGISTRY_ABI), sp = new Interface(SPONSOR_ABI);
const sel = (iface, name) => iface.getFunction(name).selector;

/** A scripted chain. Override any piece per test. */
function chain(over = {}) {
  const c = {
    account: { nonce: "0x2", balance: "0x0" }, nonce: 2n, balance: 0n, baseFee: GWEI,
    locked: 1000n * 10n ** 18n, maxGasPrice: 20n * GWEI, withdrawal: 0n,
    quotaRemaining: 10n ** 16n, period: 20794n,
    willPay: () => true, body: () => "0x", bodyGas: 30000n, willPayGas: 31000n, ...over,
  };
  const calls = [];
  const send = async (method, params) => {
    calls.push(method);
    const [p0] = params;
    switch (method) {
      case "eth_chainId": return "0xa8231";
      case "eth_getBlockByNumber": return { number: "0x100", timestamp: "0x1", baseFeePerGas: hex(c.baseFee), transactions: [] };
      case "eth_getTransactionCount": return hex(c.nonce);
      case "eth_getAccount": return c.account;
      case "eth_getBalance": return hex(c.balance);
      case "eth_getCode": return p0.toLowerCase() === PAYER.toLowerCase() ? "0x60" : "0x";
      case "eth_estimateGas": {
        if ((p0.data ?? "0x").startsWith("0x1e0cf379")) return hex(21000n + c.willPayGas + calldataCost(p0.data));
        return hex(21000n + c.bodyGas + calldataCost(p0.data ?? "0x"));
      }
      case "eth_call": {
        const to = p0.to?.toLowerCase(), d = p0.data ?? "0x";
        if (to === REGISTRY.toLowerCase()) {
          if (d.startsWith(sel(reg, "lockedBalanceOf"))) return word(c.locked);
          if (d.startsWith(sel(reg, "maxGasPriceOf"))) return word(c.maxGasPrice);
          if (d.startsWith(sel(reg, "withdrawalOf"))) return AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [c.withdrawal, 0]);
        }
        if (to === PAYER.toLowerCase()) {
          if (d.startsWith("0x1e0cf379")) {
            const [ctx] = sp.decodeFunctionData("willPay", d);
            if (p0.from.toLowerCase() !== ctx.sender.toLowerCase()) return word(0);
            if (c.noOverride && params[2]) throw rpcError("invalid params: state override not supported");
            return word(c.willPay(ctx, BigInt(p0.gasPrice ?? 0)) ? 1 : 0);
          }
          if (d.startsWith(sel(sp, "registry"))) return AbiCoder.defaultAbiCoder().encode(["address"], [REGISTRY]);
          if (d.startsWith(sel(sp, "currentPeriod"))) return word(c.period);
          if (d.startsWith(sel(sp, "allowanceOf"))) return AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [c.quotaRemaining, c.period]);
          throw rpcError("execution reverted");
        }
        return c.body(p0);
      }
      default: throw new Error("unscripted " + method);
    }
  };
  return { send, calls };
}
function calldataCost(d) { let g = 0n; for (let i = 2; i < d.length; i += 2) g += d.slice(i, i + 2) === "00" ? 4n : 16n; return g; }
function rpcError(message, data) { const e = new Error(message); e.data = data; return e; }
const req = (extra = {}) => ({ from: SENDER, to: TARGET, payer: PAYER, data: "0x12345678", ...extra });
const codes = (r, status = "fail") => r.checks.filter((c) => c.status === status).map((c) => c.code);

test("a healthy request passes and the guard sizes the gas limit itself", async () => {
  const r = await preflight(chain(), req());
  assert.equal(r.verdict, "SEND");
  assert.equal(r.outcome, Outcome.SPONSORED_SUCCESS);
  assert.equal(r.gas.needed, r.gas.intrinsic + 31000n + 30000n);
  assert.equal(r.tx.gasLimit, (r.gas.needed * 120n) / 100n);
  assert.equal(r.cost.quotaReserve, r.tx.gasLimit * GWEI);
});

test("a sender that was never activated is blocked with the node's own reason", async () => {
  const r = await preflight(chain({ account: null, nonce: 0n }), req());
  assert.deepEqual(codes(r), ["SENDER_NOT_ACTIVATED"]);
  assert.equal(r.outcome, Outcome.NOT_SPONSORED);
});

test("an application revert is caught before it can burn sponsor quota", async () => {
  const revert = "0x08c379a0" + AbiCoder.defaultAbiCoder().encode(["string"], ["amount must be positive"]).slice(2);
  const r = await preflight(chain({ body: () => { throw rpcError("execution reverted", revert); } }), req({ gasLimit: 120000n }));
  assert.deepEqual(codes(r), ["BODY_WOULD_REVERT"]);
  assert.equal(r.outcome, Outcome.SPONSORED_REVERT); // the sponsor would have said yes and paid
  assert.match(r.checks.find((c) => c.code === "BODY_WOULD_REVERT").message, /amount must be positive/);
});

test("an undersized gas limit is a revert in waiting; an oversized one wastes quota", async () => {
  const under = await preflight(chain(), req({ gasLimit: 60000n }));
  assert.deepEqual(codes(under), ["GAS_UNDERSIZED"]);
  assert.equal(under.outcome, Outcome.SPONSORED_REVERT);
  const over = await preflight(chain(), req({ gasLimit: 500000n }));
  assert.equal(over.verdict, "SEND");
  assert.deepEqual(codes(over, "warn"), ["GAS_OVERSIZED"]);
});

test("quota is checked independently of the willPay simulation", async () => {
  // willPay says yes, but the published quota cannot cover gasLimit x maxFeePerGas.
  const r = await preflight(chain({ quotaRemaining: 10n ** 13n }), req({ gasLimit: 100000n }));
  assert.deepEqual(codes(r), ["QUOTA_EXHAUSTED"]);
  assert.equal(r.outcome, Outcome.NOT_SPONSORED);
});

test("willPay is simulated at the real gas price, not at zero", async () => {
  // A sponsor that prices its reservation from the block's base fee: an unpriced eth_call sees
  // basefee 0 and everything looks free; at 1 gwei the same request is refused.
  const priced = (ctx, gasPrice) => ctx.gasLimit * gasPrice <= 10n ** 13n;
  const r = await preflight(chain({ willPay: priced, quotaRemaining: 10n ** 18n }), req({ gasLimit: 100000n }));
  assert.deepEqual(codes(r), ["WILLPAY_REFUSED"]);
  // An endpoint without state overrides can only simulate at zero: the guard says so instead of trusting it.
  const blind = await preflight(chain({ willPay: priced, quotaRemaining: 10n ** 18n, noOverride: true }), req({ gasLimit: 100000n }));
  assert.equal(blind.verdict, "SEND");
  assert.deepEqual(codes(blind, "warn"), ["WILLPAY_UNPRICED"]);
});

test("a refusal by the sponsor, a wrong nonce, a fee above the vault cap and missing value all block", async () => {
  assert.deepEqual(codes(await preflight(chain({ willPay: () => false }), req())), ["WILLPAY_REFUSED"]);
  assert.deepEqual(codes(await preflight(chain(), req({ nonce: 9 }))), ["NONCE_MISMATCH"]);
  assert.deepEqual(codes(await preflight(chain(), req({ maxFeePerGas: 21n * GWEI }))).includes("FEE_ABOVE_VAULT_CAP"), true);
  assert.deepEqual(codes(await preflight(chain(), req({ value: 5n }))).includes("INSUFFICIENT_VALUE"), true);
  assert.deepEqual(codes(await preflight(chain({ withdrawal: 1n }), req())), ["VAULT_WITHDRAWAL_PENDING"]);
  assert.deepEqual(codes(await preflight(chain({ baseFee: 2n * GWEI }), req({ maxFeePerGas: GWEI }))), ["FEE_BELOW_BASE_FEE"]);
});

test("explainRefusal names the field that broke the sponsor's rule", async () => {
  const onlyTarget = chain({ willPay: (ctx) => ctx.calls[0].to.toLowerCase() === TARGET.toLowerCase() && ctx.calls[0].value === 0n && ctx.gasLimit <= 200000n });
  assert.equal((await explainRefusal(onlyTarget, req())).accepted, true);
  const value = await explainRefusal(onlyTarget, req({ value: 1n }));
  assert.deepEqual(value.causes.map((c) => c.field), ["value"]);
  const gas = await explainRefusal(onlyTarget, req({ gasLimit: 5_000_000n }));
  assert.deepEqual(gas.causes.map((c) => c.field), ["gasLimit"]);
  assert.ok(gas.gasCap > 199000n && gas.gasCap <= 200000n);
  const stranger = await explainRefusal(chain({ willPay: () => false }), req());
  assert.equal(stranger.causes.length, 0);
});

// --- attribution -------------------------------------------------------------------------
function ledger({ type = "0x53", status = "0x1", senderBefore, senderAfter, vaultBefore, vaultAfter, gasUsed = 58730n, input = "0x" }) {
  const hash = "0x" + "ab".repeat(32);
  const tx = { hash, type, from: SENDER.toLowerCase(), to: TARGET.toLowerCase(), value: "0x0", gas: hex(100000n), maxFeePerGas: hex(GWEI), payer: PAYER.toLowerCase(), input };
  const receipt = { transactionHash: hash, blockNumber: "0x10", status, gasUsed: hex(gasUsed), effectiveGasPrice: hex(GWEI), logs: [], payer: PAYER.toLowerCase() };
  return {
    hash,
    send: async (method, [p0, p1]) => {
      if (method === "eth_getTransactionByHash") return tx;
      if (method === "eth_getTransactionReceipt") return receipt;
      if (method === "eth_getBlockByNumber") return { number: "0x10", transactions: [tx] };
      if (method === "eth_getBalance") return hex(p1 === "0xf" ? senderBefore : senderAfter);
      if (method === "eth_call") {
        if (p0.data.startsWith(sel(reg, "lockedBalanceOf"))) return word(p1 === "0xf" ? vaultBefore : vaultAfter);
        return word(0);
      }
      throw new Error("unscripted " + method);
    },
  };
}

test("attribution: sponsored success reconciles the vault debit to the wei", async () => {
  const l = ledger({ senderBefore: 0n, senderAfter: 0n, vaultBefore: 10n ** 18n, vaultAfter: 10n ** 18n - 58730n * GWEI });
  const a = await attributeTx(l, l.hash);
  assert.equal(a.kind, Kind.SPONSORED_SUCCESS);
  assert.equal(a.paidBy, Paid.PAYER);
  assert.equal(a.settlement.reconciled, true);
  assert.equal(a.fee, 58730n * GWEI);
  assert.equal(a.quota.reservedAtLimit, 100000n * GWEI); // what a limit-based sponsor deducts
});

test("attribution: an accepted call that reverts is still paid by the sponsor", async () => {
  const l = ledger({ status: "0x0", senderBefore: 5n, senderAfter: 5n, vaultBefore: 10n ** 18n, vaultAfter: 10n ** 18n - 58730n * GWEI });
  const a = await attributeTx(l, l.hash);
  assert.equal(a.kind, Kind.SPONSORED_REVERT);
  assert.equal(a.paidBy, Paid.PAYER);
});

test("attribution: a 0x53 transaction whose fee left the sender's balance is flagged", async () => {
  const fee = 58730n * GWEI;
  const l = ledger({ senderBefore: fee + 7n, senderAfter: 7n, vaultBefore: 10n ** 18n, vaultAfter: 10n ** 18n });
  const a = await attributeTx(l, l.hash);
  assert.equal(a.kind, Kind.REJECTED_SENDER_CHARGED);
  assert.equal(a.paidBy, Paid.SENDER);
  assert.equal(a.settlement.debited, 0n);
});

test("attribution: a direct willPay call is an ordinary self-paid transaction", async () => {
  const fee = 58730n * GWEI;
  const l = ledger({ type: "0x2", input: "0x1e0cf379", senderBefore: fee, senderAfter: 0n });
  const a = await attributeTx(l, l.hash);
  assert.equal(a.kind, Kind.SELF_PAID_WILLPAY);
  assert.equal(a.paidBy, Paid.SENDER);
  assert.equal(a.settlement, null);
});

test("attribution: a transaction that was never mined paid nothing", async () => {
  const a = await attributeTx({ send: async () => null }, "0x" + "cd".repeat(32));
  assert.equal(a.kind, Kind.NOT_INCLUDED);
  assert.equal(a.paidBy, Paid.NOBODY);
});

// --- concurrency -------------------------------------------------------------------------
import { judgeSingleSlot, reconstructOrder } from "../src/index.mjs";

test("concurrency: order comes from receipts, and one slot means at most one approval", () => {
  const row = (label, block, index, paidBy, kind) => ({ label, attribution: { block, index, paidBy, kind } });
  // Submitted A then B, but B executed first in the same block and took the slot.
  const ordered = reconstructOrder([
    row("A", 100n, 7n, Paid.SENDER, Kind.REJECTED_SENDER_CHARGED),
    row("B", 100n, 2n, Paid.PAYER, Kind.SPONSORED_SUCCESS),
  ]);
  assert.deepEqual(ordered.map((o) => o.label), ["B", "A"]);
  const v = judgeSingleSlot(ordered);
  assert.equal(v.ok, true);
  assert.equal(v.winner, "B");
  assert.equal(v.sameBlock, true);
  // Both approved would be a real discrepancy.
  const both = judgeSingleSlot(reconstructOrder([row("A", 100n, 1n, Paid.PAYER, Kind.SPONSORED_SUCCESS), row("B", 101n, 0n, Paid.PAYER, Kind.SPONSORED_SUCCESS)]));
  assert.equal(both.ok, false);
  assert.equal(both.sameBlock, false);
  // A request the node refused outright sorts last and counts as not approved.
  const refused = reconstructOrder([{ label: "A", rejected: { code: "NODE_REJECTED" } }, row("B", 5n, 0n, Paid.PAYER, Kind.SPONSORED_SUCCESS)]);
  assert.deepEqual(refused.map((o) => o.position), [1, null]);
  assert.equal(judgeSingleSlot(refused).approved, 1);
});
