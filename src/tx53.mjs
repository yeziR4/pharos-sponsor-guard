// Codec for the Pharos sponsored transaction envelope (EIP-2718 type 0x53).
//
//   0x53 || rlp([chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
//                to, value, data, access_list, payer, payer_data, y_parity, r, s])
//
// The sender signs keccak256(0x53 || rlp(first 11 fields)). An EOA payer signs
// keccak256(0x53 || 0x00 || rlp([chain_id, sender, nonce, max_priority_fee_per_gas,
// max_fee_per_gas, gas_limit])) and ships it as payer_data = r || s || y_parity (65 bytes).
// A contract payer is asked through willPay(PaymentContext) instead.

import {
  AbiCoder,
  SigningKey,
  computeAddress,
  concat,
  dataLength,
  decodeRlp,
  encodeRlp,
  getAddress,
  getBytes,
  hexlify,
  keccak256,
  recoverAddress,
  toBeHex,
  zeroPadValue,
} from "ethers";
import { PAYMENT_CONTEXT_TUPLE, TX_TYPE, WILL_PAY_SELECTOR } from "./constants.mjs";

const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const TYPE_PREFIX = "0x53";
const PAYER_DOMAIN_PREFIX = "0x5300";

export class Tx53Error extends Error {
  constructor(code, message) {
    super(message);
    this.name = "Tx53Error";
    this.code = code;
  }
}

function uint(name, value, max) {
  let v;
  try {
    v = BigInt(value ?? 0);
  } catch {
    throw new Tx53Error("BAD_FIELD", `${name} is not an integer`);
  }
  if (v < 0n || v > max) throw new Tx53Error("BAD_FIELD", `${name} is out of range`);
  return v;
}

const scalar = (v) => (v === 0n ? "0x" : toBeHex(v));
const fromScalar = (hex) => (hex === "0x" ? 0n : BigInt(hex));

/** Validate and canonicalise a transaction request. Throws Tx53Error on a malformed field. */
export function normalize(tx) {
  if (tx.payer === undefined || tx.payer === null) throw new Tx53Error("BAD_PAYER", "payer is required");
  const payer = getAddress(tx.payer);
  if (payer === ZERO_ADDRESS) throw new Tx53Error("BAD_PAYER", "payer must not be the zero address");
  const out = {
    chainId: uint("chainId", tx.chainId, U64_MAX),
    nonce: uint("nonce", tx.nonce, U64_MAX),
    maxPriorityFeePerGas: uint("maxPriorityFeePerGas", tx.maxPriorityFeePerGas, U64_MAX),
    maxFeePerGas: uint("maxFeePerGas", tx.maxFeePerGas, U64_MAX),
    gasLimit: uint("gasLimit", tx.gasLimit ?? tx.gas, U64_MAX),
    to: tx.to === null || tx.to === undefined || tx.to === "0x" ? null : getAddress(tx.to),
    value: uint("value", tx.value, U256_MAX),
    data: hexlify(tx.data ?? tx.input ?? "0x"),
    accessList: (tx.accessList ?? []).map((e) => ({
      address: getAddress(e.address),
      storageKeys: (e.storageKeys ?? []).map((k) => zeroPadValue(k, 32)),
    })),
    payer,
    payerData: hexlify(tx.payerData ?? "0x"),
  };
  if (out.maxPriorityFeePerGas > out.maxFeePerGas) {
    throw new Tx53Error("BAD_FEES", "maxPriorityFeePerGas exceeds maxFeePerGas");
  }
  return out;
}

function unsignedFields(t) {
  return [
    scalar(t.chainId),
    scalar(t.nonce),
    scalar(t.maxPriorityFeePerGas),
    scalar(t.maxFeePerGas),
    scalar(t.gasLimit),
    t.to ?? "0x",
    scalar(t.value),
    t.data,
    t.accessList.map((e) => [e.address, e.storageKeys]),
    t.payer,
    t.payerData,
  ];
}

/** Digest the sender signs. Commits to the call, the payer and the payer data. */
export function senderDigest(tx) {
  return keccak256(concat([TYPE_PREFIX, encodeRlp(unsignedFields(normalize(tx)))]));
}

/** Digest an EOA payer signs. Binds sender, nonce, fees and gas limit - not the call. */
export function payerDigest(tx, sender) {
  const t = normalize(tx);
  return keccak256(
    concat([
      PAYER_DOMAIN_PREFIX,
      encodeRlp([
        scalar(t.chainId),
        getAddress(sender),
        scalar(t.nonce),
        scalar(t.maxPriorityFeePerGas),
        scalar(t.maxFeePerGas),
        scalar(t.gasLimit),
      ]),
    ]),
  );
}

function signingKeyOf(signer) {
  if (signer instanceof SigningKey) return signer;
  if (signer?.signingKey instanceof SigningKey) return signer.signingKey; // ethers Wallet
  if (typeof signer === "string") return new SigningKey(signer);
  throw new Tx53Error("BAD_SIGNER", "signer must be a private key, an ethers Wallet or a SigningKey");
}

/** Address controlled by a signer (private key, ethers Wallet or SigningKey). */
export function addressOf(signer) {
  return computeAddress(signingKeyOf(signer).publicKey);
}

/** Sign as the sender and return { raw, hash, sender, tx }. Nothing is broadcast. */
export function signTx53(tx, signer) {
  const t = normalize(tx);
  const key = signingKeyOf(signer);
  const sig = key.sign(senderDigest(t));
  const raw = concat([
    TYPE_PREFIX,
    encodeRlp([...unsignedFields(t), scalar(BigInt(sig.yParity)), scalar(BigInt(sig.r)), scalar(BigInt(sig.s))]),
  ]);
  return { raw, hash: keccak256(raw), sender: recoverAddress(senderDigest(t), sig), tx: t };
}

/** Build the 65-byte payer_data an EOA payer must provide (r || s || y_parity). */
export function signPayerEoa(tx, sender, payerSigner) {
  const sig = signingKeyOf(payerSigner).sign(payerDigest(tx, sender));
  return concat([sig.r, sig.s, sig.yParity ? "0x01" : "0x00"]);
}

/** Recover the EOA payer from payer_data, or null when payer_data is not a valid signature. */
export function recoverPayerEoa(tx, sender) {
  const t = normalize(tx);
  if (dataLength(t.payerData) !== 65) return null;
  const b = getBytes(t.payerData);
  if (b[64] > 1) return null;
  try {
    return recoverAddress(payerDigest(t, sender), {
      r: hexlify(b.slice(0, 32)),
      s: hexlify(b.slice(32, 64)),
      yParity: b[64],
    });
  } catch {
    return null;
  }
}

/** Decode a signed raw 0x53 transaction. Rejects anything but the exact 14-field layout. */
export function parseTx53(raw) {
  const bytes = getBytes(raw);
  if (bytes[0] !== TX_TYPE) throw new Tx53Error("BAD_TYPE", "not a type 0x53 transaction");
  const f = decodeRlp(hexlify(bytes.slice(1)));
  if (!Array.isArray(f) || f.length !== 14) {
    throw new Tx53Error("BAD_SHAPE", `expected 14 fields, got ${Array.isArray(f) ? f.length : "a non-list"}`);
  }
  const tx = normalize({
    chainId: fromScalar(f[0]),
    nonce: fromScalar(f[1]),
    maxPriorityFeePerGas: fromScalar(f[2]),
    maxFeePerGas: fromScalar(f[3]),
    gasLimit: fromScalar(f[4]),
    to: f[5] === "0x" ? null : f[5],
    value: fromScalar(f[6]),
    data: f[7],
    accessList: f[8].map(([address, storageKeys]) => ({ address, storageKeys })),
    payer: f[9],
    payerData: f[10],
  });
  const yParity = Number(fromScalar(f[11]));
  if (yParity > 1) throw new Tx53Error("BAD_SIGNATURE", "y_parity must be 0 or 1");
  const signature = { r: zeroPadValue(f[12], 32), s: zeroPadValue(f[13], 32), yParity };
  const sender = recoverAddress(senderDigest(tx), signature);
  return { tx, sender, signature, hash: keccak256(hexlify(bytes)) };
}

/** Rebuild the raw transaction from the JSON an RPC node returns for eth_getTransactionByHash. */
export function rawFromRpcTx(rpcTx) {
  const t = normalize({ ...rpcTx, gasLimit: rpcTx.gas });
  return concat([
    TYPE_PREFIX,
    encodeRlp([
      ...unsignedFields(t),
      scalar(BigInt(rpcTx.yParity ?? rpcTx.v)),
      scalar(BigInt(rpcTx.r)),
      scalar(BigInt(rpcTx.s)),
    ]),
  ]);
}

/** Gas charged per calldata byte: 4 for a zero byte, 16 otherwise. */
export function calldataGas(data) {
  let gas = 0n;
  for (const b of getBytes(data ?? "0x")) gas += b === 0 ? 4n : 16n;
  return gas;
}

/**
 * Intrinsic gas of a 0x53 transaction. payer_data is charged at calldata rates on top of the
 * usual EIP-1559 intrinsic cost, so a long voucher makes every sponsored call more expensive.
 */
export function intrinsicGas(tx) {
  const t = normalize(tx);
  let gas = 21000n + calldataGas(t.data) + calldataGas(t.payerData);
  for (const e of t.accessList) gas += 2400n + 1900n * BigInt(e.storageKeys.length);
  if (t.to === null) gas += 32000n + 2n * BigInt(Math.ceil(dataLength(t.data) / 32));
  return gas;
}

/** The PaymentContext tuple the node hands to a contract payer. `calls` always has one entry. */
export function paymentContext(tx, sender) {
  const t = normalize(tx);
  return [
    t.chainId,
    getAddress(sender),
    t.nonce,
    t.gasLimit,
    t.maxFeePerGas,
    t.maxPriorityFeePerGas,
    [[t.to ?? ZERO_ADDRESS, t.value, t.data]],
    t.payerData,
  ];
}

/** Calldata for willPay(PaymentContext), exactly as the node builds it. */
export function willPayCalldata(tx, sender) {
  return concat([
    WILL_PAY_SELECTOR,
    AbiCoder.defaultAbiCoder().encode([PAYMENT_CONTEXT_TUPLE], [paymentContext(tx, sender)]),
  ]);
}
