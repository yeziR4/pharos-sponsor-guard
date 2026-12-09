#!/usr/bin/env node
// Deploy contracts/RefApp.sol (positive integers succeed, zero reverts) as a rehearsal target.
//
//   node --env-file=.env scripts/deploy-refapp.mjs
//
// This is an ordinary self-paid transaction from KEY_A, so A needs a little PHRS. Put the
// printed address in .env as TARGET.

import { readFileSync } from "node:fs";
import { Wallet, formatEther } from "ethers";
import { ATLANTIC, addressOf, createRpc, waitForReceipt } from "../src/index.mjs";

const key = process.env.KEY_A;
if (!key) {
  console.error("missing KEY_A. Run with: node --env-file=.env scripts/deploy-refapp.mjs");
  process.exit(1);
}
const rpc = createRpc(process.env.PSG_RPC_URL ?? ATLANTIC.rpcUrl);
const artifact = JSON.parse(readFileSync(new URL("../contracts/RefApp.json", import.meta.url), "utf8"));
const from = addressOf(key);

const [balance, nonce, head] = await Promise.all([
  rpc.send("eth_getBalance", [from, "latest"]).then(BigInt),
  rpc.send("eth_getTransactionCount", [from, "pending"]).then(Number),
  rpc.send("eth_getBlockByNumber", ["latest", false]),
]);
const maxFeePerGas = BigInt(head.baseFeePerGas);
const gasLimit = (BigInt(await rpc.send("eth_estimateGas", [{ from, data: artifact.bytecode }])) * 12n) / 10n;
const cost = gasLimit * maxFeePerGas;
if (balance < cost) {
  console.error(`${from} holds ${formatEther(balance)} PHRS; deployment needs up to ${formatEther(cost)} PHRS. Fund it from the faucet first.`);
  process.exit(1);
}

const raw = await new Wallet(key).signTransaction({
  type: 2, chainId: ATLANTIC.chainId, nonce, to: null, data: artifact.bytecode, gasLimit, maxFeePerGas, maxPriorityFeePerGas: 0n, value: 0n,
});
const hash = await rpc.send("eth_sendRawTransaction", [raw]);
const receipt = await waitForReceipt(rpc, hash);
if (!receipt || BigInt(receipt.status) !== 1n) {
  console.error(`deployment did not confirm: ${ATLANTIC.explorer}/tx/${hash}`);
  process.exit(1);
}
console.log(`RefApp deployed at ${receipt.contractAddress}\n  tx ${ATLANTIC.explorer}/tx/${hash}\n\nSet TARGET=${receipt.contractAddress} in .env`);
