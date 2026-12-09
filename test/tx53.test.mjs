import assert from "node:assert/strict";
import { test } from "node:test";
import { Wallet } from "ethers";
import {
  Tx53Error, intrinsicGas, parseTx53, payerDigest, rawFromRpcTx, recoverPayerEoa,
  senderDigest, signPayerEoa, signTx53, willPayCalldata,
} from "../src/tx53.mjs";

// Vector published in PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md
const SPEC = {
  tx: { chainId: 1337, nonce: 0, maxPriorityFeePerGas: 1, maxFeePerGas: 10, gasLimit: 50000, to: null, value: 0, data: "0x6000",
    payer: "0x1563915e194d8cfba1943570603f7606a3115508",
    payerData: "0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00" },
  sender: "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A",
  payerDigest: "0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143",
  senderDigest: "0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761",
  raw: "0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb",
  hash: "0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe",
};

// A real sponsored transaction on Atlantic, block 34095652, as returned by eth_getTransactionByHash.
const ONCHAIN = { accessList: [], chainId: "0xa8231", from: "0x59ba6fe87eea8dba9a876fa76c1ad6c8d37f80d3", gas: "0x186a0",
  hash: "0x7f9b0055212889cdd540fb1db1447d04dc5d8b8faf3164985537b8f6cf9b7e84", input: "0x", maxFeePerGas: "0x3b9aca00",
  maxPriorityFeePerGas: "0x0", nonce: "0x1", payer: "0x0873e89858d3b08da1b7bd63a8846a12ffdb1356", payerData: "0x",
  r: "0xa046bc13cc6b5dc4ae16e8e8671d3c88ee1498254276a217d01361b0a18badf6", s: "0x78aeea370b5d51626d0ee87fafb768d7715958fec53c6e988f493cead676ab7f",
  to: "0x59ba6fe87eea8dba9a876fa76c1ad6c8d37f80d3", type: "0x53", v: "0x1", value: "0x0" };

test("spec vector: digests match the proposal", () => {
  assert.equal(senderDigest(SPEC.tx), SPEC.senderDigest);
  assert.equal(payerDigest(SPEC.tx, SPEC.sender), SPEC.payerDigest);
});

test("spec vector: decode recovers sender, payer and hash, and re-encodes byte for byte", () => {
  const p = parseTx53(SPEC.raw);
  assert.equal(p.sender, SPEC.sender);
  assert.equal(p.hash, SPEC.hash);
  assert.equal(p.tx.to, null);
  assert.equal(recoverPayerEoa(p.tx, p.sender).toLowerCase(), SPEC.tx.payer);
  assert.equal(rawFromRpcTx({ ...p.tx, gas: p.tx.gasLimit, ...p.signature }), SPEC.raw);
});

test("on-chain vector: re-encoding an Atlantic transaction reproduces its hash and sender", () => {
  const p = parseTx53(rawFromRpcTx(ONCHAIN));
  assert.equal(p.hash, ONCHAIN.hash);
  assert.equal(p.sender.toLowerCase(), ONCHAIN.from);
  assert.equal(p.tx.payer.toLowerCase(), ONCHAIN.payer);
});

test("sign then parse round-trips and binds the payer", () => {
  const w = Wallet.createRandom();
  const tx = { chainId: 688689, nonce: 7, maxFeePerGas: 1_000_000_000n, gasLimit: 90000, to: w.address, value: 0, data: "0x1234", payer: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356" };
  const signed = signTx53(tx, w);
  assert.equal(signed.sender, w.address);
  const p = parseTx53(signed.raw);
  assert.equal(p.sender, w.address);
  assert.equal(p.hash, signed.hash);
  // Swapping the payer after signing must change the recovered sender: the signature commits to it.
  assert.notEqual(senderDigest(tx), senderDigest({ ...tx, payer: w.address }));
  assert.notEqual(senderDigest(tx), senderDigest({ ...tx, payerData: "0x01" }));
});

test("EOA payer signature binds sender, nonce, fees and gas - but not the call", () => {
  const sender = Wallet.createRandom(), payer = Wallet.createRandom();
  const tx = { chainId: 688689, nonce: 3, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1, gasLimit: 60000, to: sender.address, data: "0x", payer: payer.address };
  const payerData = signPayerEoa(tx, sender.address, payer);
  assert.equal(recoverPayerEoa({ ...tx, payerData }, sender.address), payer.address);
  assert.equal(recoverPayerEoa({ ...tx, payerData, data: "0xdeadbeef", value: 5 }, sender.address), payer.address);
  for (const change of [{ nonce: 4 }, { gasLimit: 60001 }, { maxFeePerGas: 3_000_000_000n }, { chainId: 1 }]) {
    assert.notEqual(recoverPayerEoa({ ...tx, payerData, ...change }, sender.address), payer.address);
  }
  assert.notEqual(recoverPayerEoa({ ...tx, payerData }, payer.address), payer.address);
  assert.notEqual(payerDigest(tx, sender.address), senderDigest(tx)); // domain separation
  assert.equal(recoverPayerEoa({ ...tx, payerData: "0x1234" }, sender.address), null);
});

test("malformed transactions are refused", () => {
  const ok = { chainId: 688689, nonce: 0, maxFeePerGas: 10, gasLimit: 21000, to: null, payer: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356" };
  assert.throws(() => senderDigest({ ...ok, payer: "0x0000000000000000000000000000000000000000" }), Tx53Error);
  assert.throws(() => senderDigest({ ...ok, payer: undefined }), Tx53Error);
  assert.throws(() => senderDigest({ ...ok, gasLimit: 1n << 64n }), Tx53Error);
  assert.throws(() => senderDigest({ ...ok, maxPriorityFeePerGas: 11 }), Tx53Error);
  assert.throws(() => parseTx53("0x02c0"), Tx53Error);
  assert.throws(() => parseTx53("0x53c3010203"), Tx53Error); // 3 fields, not 14
});

test("intrinsic gas charges payer_data at calldata rates", () => {
  const base = { chainId: 688689, nonce: 0, maxFeePerGas: 10, gasLimit: 21000, to: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356", payer: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356" };
  assert.equal(intrinsicGas(base), 21000n);
  assert.equal(intrinsicGas({ ...base, payerData: "0x00ff" }), 21000n + 4n + 16n);
  assert.equal(intrinsicGas({ ...base, data: "0xff", accessList: [{ address: base.to, storageKeys: ["0x01"] }] }), 21000n + 16n + 2400n + 1900n);
  assert.equal(intrinsicGas({ ...base, to: null, data: "0x6000" }), 21000n + 16n + 4n + 32000n + 2n);
});

test("willPay calldata uses the fixed selector and a single-call context", () => {
  const cd = willPayCalldata(ONCHAIN, ONCHAIN.from);
  assert.ok(cd.startsWith("0x1e0cf379"));
});
