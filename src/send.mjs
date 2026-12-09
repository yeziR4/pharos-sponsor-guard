// Guarded send: preflight, sign, broadcast, wait, attribute. The one call an app or an agent
// loop needs. It refuses to broadcast a transaction the guard would block unless told to.

import { attributeTx } from "./attribution.mjs";
import { PreflightError, preflight } from "./preflight.mjs";
import { asRpc, explainNodeError } from "./rpc.mjs";
import { addressOf, signTx53 } from "./tx53.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitForReceipt(rpcLike, hash, { timeoutMs = 60_000, pollMs = 1500 } = {}) {
  const rpc = asRpc(rpcLike);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await rpc.send("eth_getTransactionReceipt", [hash]);
    if (receipt) return receipt;
    await sleep(pollMs);
  }
  return null;
}

/**
 * @param signer   private key, ethers Wallet or SigningKey of the sender
 * @param request  same shape as preflight(); `from` defaults to the signer's address
 * @param options  preflight options, plus:
 *                 force      broadcast even if the guard says BLOCK (for boundary tests)
 *                 attribute  attribute the fee after confirmation (default true)
 * @returns { report, hash, raw, receipt, attribution } or, when the node refuses the
 *          transaction at admission, { report, rejected: { code, hint, nodeMessage } }
 */
export async function guardedSend(rpcLike, signer, request, options = {}) {
  const rpc = asRpc(rpcLike);
  const { force = false, attribute = true, timeoutMs, ...preflightOptions } = options;
  const signerAddress = addressOf(signer);
  const from = request.from ?? signerAddress;
  if (from.toLowerCase() !== signerAddress.toLowerCase()) throw new Error("request.from does not match the signer");

  const report = await preflight(rpc, { ...request, from }, preflightOptions);
  if (!report.ok && !force) throw new PreflightError(report);
  if (!report.tx) throw new PreflightError(report); // malformed beyond signing

  const signed = signTx53(report.tx, signer);
  let hash;
  try {
    hash = await rpc.send("eth_sendRawTransaction", [signed.raw]);
  } catch (e) {
    return { report, raw: signed.raw, hash: signed.hash, rejected: explainNodeError(e) };
  }
  const receipt = await waitForReceipt(rpc, hash, { timeoutMs });
  const attribution = attribute && receipt ? await attributeTx(rpc, hash, { registry: preflightOptions.registry }) : null;
  return { report, raw: signed.raw, hash, receipt, attribution };
}
