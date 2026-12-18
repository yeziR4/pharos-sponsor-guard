// Minimal JSON-RPC client. Everything else in the toolkit depends only on `rpc.send(method,
// params)`, so an ethers provider, a viem transport wrapper or a test double all plug in.
//
// The public Atlantic endpoint allows 500 requests per five minutes, so the client paces
// itself and backs off on HTTP 429 rather than failing a verification run half way.

import { AbiCoder, dataLength, dataSlice } from "ethers";
import { NODE_ERRORS } from "./constants.mjs";

export class RpcError extends Error {
  constructor(method, error) {
    super(`${method}: ${error?.message ?? "request failed"}`);
    this.name = "RpcError";
    this.method = method;
    this.rpcCode = error?.code;
    this.data = typeof error?.data === "string" ? error.data : error?.data?.data;
    this.nodeMessage = error?.message ?? "";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createRpc(url, { minIntervalMs = 120, retries = 5, fetchImpl = fetch } = {}) {
  let id = 0;
  let nextSlot = 0;
  let requests = 0;
  async function send(method, params = []) {
    for (let attempt = 0; ; attempt++) {
      const wait = nextSlot - Date.now();
      nextSlot = Math.max(Date.now(), nextSlot) + minIntervalMs;
      if (wait > 0) await sleep(wait);
      requests++;
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        });
      } catch (e) {
        if (attempt >= retries) throw new RpcError(method, { message: `network error: ${e.message}` });
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= retries) throw new RpcError(method, { message: `HTTP ${res.status}` });
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new RpcError(method, { message: `HTTP ${res.status}` });
      const body = await res.json();
      if (body.error) throw new RpcError(method, body.error);
      return body.result;
    }
  }
  return { send, url, stats: () => ({ requests }) };
}

/** Accept a URL, an object with send(), or an EIP-1193 style object with request(). */
export function asRpc(target) {
  if (typeof target === "string") return createRpc(target);
  if (typeof target?.send === "function") return target;
  if (typeof target?.request === "function") {
    return { send: (method, params = []) => target.request({ method, params }) };
  }
  throw new TypeError("expected an RPC URL or an object with send(method, params)");
}

export const toQuantity = (v) => "0x" + BigInt(v).toString(16);
export const blockTag = (b) => (typeof b === "string" && !b.startsWith("0x") ? b : toQuantity(b));

export async function ethCall(rpc, { from, to, data, value, gas, gasPrice }, block = "latest", stateOverride) {
  const call = { to, data: data ?? "0x" };
  if (from) call.from = from;
  if (value) call.value = toQuantity(value);
  if (gas) call.gas = toQuantity(gas);
  if (gasPrice) call.gasPrice = toQuantity(gasPrice);
  return rpc.send("eth_call", stateOverride ? [call, blockTag(block), stateOverride] : [call, blockTag(block)]);
}

const TRUE_WORD = "0x" + "0".repeat(63) + "1";
const SIMULATION_BALANCE = "0x56bc75e2d63100000"; // 100 PHRS, only inside the simulation

/**
 * Ask a contract payer whether it would pay, the way the node asks: caller = sender, at the
 * price the transaction will actually run at.
 *
 * The price matters. An eth_call without a gas price runs with block.basefee = 0, and a sponsor
 * that prices its reservation from the base fee (Atlantic's FaucetSponsor reserves
 * gasLimit x min(maxFeePerGas, basefee + priority fee)) then sees every request as free and
 * answers yes to all of them. Simulating with a price needs the sender to afford the gas inside
 * the simulation, so the sender's balance is overridden for this one call. If the endpoint
 * does not support state overrides the call falls back to the unpriced form and says so.
 *
 * @returns { accepted, priced, returned?, reverted? }
 */
export async function simulateWillPay(rpc, { sender, payer, data, gasPrice, gas = 2_000_000n }, block = "latest") {
  const base = { from: sender, to: payer, data };
  const read = (out) => ({ accepted: out === TRUE_WORD, returned: out });
  if (gasPrice && BigInt(gasPrice) > 0n) {
    try {
      const out = await ethCall(rpc, { ...base, gas, gasPrice }, block, { [sender]: { balance: SIMULATION_BALANCE } });
      return { ...read(out), priced: true };
    } catch (e) {
      if (e.data && e.data !== "0x") return { accepted: false, priced: true, reverted: decodeRevert(e.data) };
      // otherwise: the endpoint refused the priced form; fall through to the unpriced one
    }
  }
  try {
    return { ...read(await ethCall(rpc, base, block)), priced: false };
  } catch (e) {
    return { accepted: false, priced: false, reverted: decodeRevert(e.data) };
  }
}

/**
 * Atlantic nodes accept `payer` and `payerData` on eth_call and eth_estimateGas and then run
 * the whole sponsored frame: willPay first, the call after. That is the closest thing to a dry
 * run of the real transaction, but it answers with a bare revert either way, so on its own it
 * cannot say whether the sponsor declined or the application reverted. The guard uses it for gas
 * sizing and as a cross-check on its own layered verdict.
 */
function sponsoredCall(tx, sender, gas) {
  const call = {
    from: sender,
    data: tx.data ?? "0x",
    value: toQuantity(tx.value ?? 0n),
    maxFeePerGas: toQuantity(tx.maxFeePerGas),
    maxPriorityFeePerGas: toQuantity(tx.maxPriorityFeePerGas ?? 0n),
    payer: tx.payer,
    payerData: tx.payerData ?? "0x",
  };
  if (tx.to) call.to = tx.to;
  if (gas) call.gas = toQuantity(gas);
  return call;
}

/** @returns { ok, returned } or { ok: false, revertData, message } */
export async function simulateSponsored(rpc, tx, sender, block = "latest") {
  try {
    return { ok: true, returned: await rpc.send("eth_call", [sponsoredCall(tx, sender, tx.gasLimit), blockTag(block)]) };
  } catch (e) {
    return { ok: false, revertData: e.data ?? null, message: e.nodeMessage ?? e.message };
  }
}

/**
 * Gas for the whole sponsored transaction (intrinsic + willPay + body). `ceiling` matters:
 * without it the node estimates under its own large default, and a sponsor that caps gasLimit
 * declines that, so the estimate fails for a transaction that is perfectly fine.
 */
export async function estimateSponsored(rpc, tx, sender, ceiling, block = "latest") {
  try {
    return BigInt(await rpc.send("eth_estimateGas", [sponsoredCall(tx, sender, ceiling), blockTag(block)]));
  } catch {
    return null;
  }
}

/** Turn revert data into something a person can read. */
export function decodeRevert(data) {
  if (!data || data === "0x") return "reverted without a reason";
  try {
    if (data.startsWith("0x08c379a0")) {
      return `Error("${AbiCoder.defaultAbiCoder().decode(["string"], dataSlice(data, 4))[0]}")`;
    }
    if (data.startsWith("0x4e487b71")) {
      return `Panic(0x${AbiCoder.defaultAbiCoder().decode(["uint256"], dataSlice(data, 4))[0].toString(16)})`;
    }
  } catch {
    /* fall through to the raw form */
  }
  return `custom error ${dataSlice(data, 0, Math.min(4, dataLength(data)))} (${dataLength(data)} bytes)`;
}

/** Map a node admission error to a stable code and a next step, when we recognise it. */
export function explainNodeError(err) {
  const message = err?.nodeMessage ?? err?.message ?? String(err);
  for (const [needle, info] of Object.entries(NODE_ERRORS)) {
    if (message.includes(needle)) return { ...info, nodeMessage: message };
  }
  return { code: "NODE_REJECTED", hint: "The node refused the transaction at admission.", nodeMessage: message };
}
