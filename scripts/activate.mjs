#!/usr/bin/env node
// Activate rehearsal accounts B and C by sending each a small transfer from A.
// An address must appear on-chain once before it can send sponsored transactions.
//
//   node --env-file=.env scripts/activate.mjs            # 0.01 PHRS each
//   node --env-file=.env scripts/activate.mjs 0.005

import { Wallet, formatEther, parseEther } from "ethers";
import { ATLANTIC, addressOf, createRpc, waitForReceipt } from "../src/index.mjs";

const { KEY_A, KEY_B, KEY_C } = process.env;
if (!KEY_A || !KEY_B || !KEY_C) {
  console.error("missing KEY_A / KEY_B / KEY_C. Run with: node --env-file=.env scripts/activate.mjs");
  process.exit(1);
}
const amount = parseEther(process.argv[2] ?? "0.01");
const rpc = createRpc(process.env.PSG_RPC_URL ?? ATLANTIC.rpcUrl);
const wallet = new Wallet(KEY_A);
const from = wallet.address;
const head = await rpc.send("eth_getBlockByNumber", ["latest", false]);
const fee = BigInt(head.baseFeePerGas);
const balance = BigInt(await rpc.send("eth_getBalance", [from, "latest"]));
let nonce = Number(await rpc.send("eth_getTransactionCount", [from, "pending"]));

for (const [name, key] of [["B", KEY_B], ["C", KEY_C]]) {
  const to = addressOf(key);
  if ((await rpc.send("eth_getAccount", [to, "latest"])) !== null) {
    console.log(`${name} ${to} is already activated`);
    continue;
  }
  if (balance < 2n * (amount + 21000n * fee)) {
    console.error(`A ${from} holds ${formatEther(balance)} PHRS, not enough to send ${formatEther(amount)} to B and C. Fund A from the faucet first.`);
    process.exit(1);
  }
  const raw = await wallet.signTransaction({ type: 2, chainId: ATLANTIC.chainId, nonce: nonce++, to, value: amount, gasLimit: 21000n, maxFeePerGas: fee, maxPriorityFeePerGas: 0n });
  const hash = await rpc.send("eth_sendRawTransaction", [raw]);
  const receipt = await waitForReceipt(rpc, hash);
  console.log(`${name} ${to} ${receipt && BigInt(receipt.status) === 1n ? "activated" : "NOT confirmed"}  ${ATLANTIC.explorer}/tx/${hash}`);
}
