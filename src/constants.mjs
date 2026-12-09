// Network constants and the ABI fragments this toolkit relies on.
// Every address/selector here was read from Atlantic Testnet (chain 688689) or from the
// official spec: PharosNetwork/pharos-proposal, proposals/sponsored_transaction.md.

export const TX_TYPE = 0x53;
export const PAYER_AUTHORIZATION_MAGIC = 0x00;
export const WILL_PAY_SELECTOR = "0x1e0cf379";

export const ATLANTIC = Object.freeze({
  chainId: 688689n,
  rpcUrl: "https://atlantic.dplabs-internal.com",
  explorer: "https://atlantic.pharosscan.xyz",
  sponsorRegistry: "0x6971878d08a820dcd2ac83a879752788ade4f6c5",
  faucetSponsor: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356", // warmup, permissionless, small daily allowance
  targetedSponsor: "0x78e4F60a08118F57b63f063bAC296cC38a4adA66", // sponsors any sender calling an allowlisted contract
  challengeSponsor: "0xfa219F1493D5ee63cEbC266327E40F0A299D431B", // per-sender budgets for the A/B/C exercises
  referenceApp: "0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983", // run(n > 0) succeeds, run(0) reverts ZeroInput()
});

export const PAYMENT_CONTEXT_TUPLE =
  "(uint256 chainId,address sender,uint64 nonce,uint64 gasLimit,uint256 maxFeePerGas,uint256 maxPriorityFeePerGas,(address to,uint256 value,bytes data)[] calls,bytes payerData)";

export const SPONSOR_ABI = [
  `function willPay(${PAYMENT_CONTEXT_TUPLE} ctx) returns (bool)`,
  "function registry() view returns (address)",
  "function lockedBalance() view returns (uint256)",
  "function owner() view returns (address)",
  // FaucetSponsor (warmup)
  "function allowanceOf(address) view returns (uint256 remaining, uint256 period)",
  "function currentPeriod() view returns (uint256)",
  "function periodSeconds() view returns (uint256)",
  // TargetedSponsor
  "function sponsoredTarget(address) view returns (address)",
];

// ChallengeSponsor: source is public in the organisers' starter kit (contracts/ChallengeSponsor.sol).
export const CHALLENGE_SPONSOR_ABI = [
  `function checkPayment(${PAYMENT_CONTEXT_TUPLE} ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)`,
  "function remainingBudgetWei(address) view returns (uint256)",
  "function granted(address) view returns (bool)",
  "function allowedTarget() view returns (address)",
  "function allowedSelector() view returns (bytes4)",
  "function maxGasLimitPerTx() view returns (uint64)",
  "function paused() view returns (bool)",
  "event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)",
];

// checkPayment's Decision enum, in contract order, with what the developer should change.
export const CHALLENGE_DECISIONS = Object.freeze([
  { name: "Approved", code: "OK", hint: "the sponsor will pay for this request" },
  { name: "Paused", code: "POLICY_PAUSED", hint: "the sponsor is paused by its operator; nothing is sponsored until it resumes" },
  { name: "WrongChain", code: "POLICY_WRONG_CHAIN", hint: "the transaction's chainId is not the chain the sponsor runs on" },
  { name: "SenderMismatch", code: "POLICY_SENDER_MISMATCH", hint: "willPay was called by an address other than the one named in the context" },
  { name: "NotSingleCall", code: "POLICY_NOT_SINGLE_CALL", hint: "the sponsor pays for exactly one call per transaction" },
  { name: "WrongTarget", code: "POLICY_WRONG_TARGET", hint: "the call must go to the sponsor's allowedTarget()" },
  { name: "NonZeroValue", code: "POLICY_NONZERO_VALUE", hint: "the sponsor refuses calls that transfer value; send value 0" },
  { name: "WrongSelector", code: "POLICY_WRONG_SELECTOR", hint: "only the sponsor's allowedSelector() is paid for" },
  { name: "GasLimitTooHigh", code: "POLICY_GAS_LIMIT_TOO_HIGH", hint: "lower gasLimit to at most the sponsor's maxGasLimitPerTx()" },
  { name: "InsufficientBudget", code: "POLICY_INSUFFICIENT_BUDGET", hint: "this sender's remaining budget is below gasLimit x maxFeePerGas (a sender that was never granted has zero)" },
]);

export const REGISTRY_ABI = [
  "function lockedBalanceOf(address) view returns (uint256)",
  "function maxGasPriceOf(address) view returns (uint256)",
  "function withdrawalOf(address) view returns (uint256 amount, uint256 unlockTime)",
  "function lock() payable",
  "function lockFor(address) payable",
  "function setMaxGasPrice(uint256)",
];

// Node admission errors seen on Atlantic, mapped to what a developer should do next.
export const NODE_ERRORS = Object.freeze({
  INVALID_ACCOUNT_ADDRESS: {
    code: "SENDER_NOT_ACTIVATED",
    hint: "The sender has never appeared on-chain. Activate it once (any inbound transfer creates the account), then retry.",
  },
  TX_SPONSOR_BELOW_WATER_LEVEL: {
    code: "VAULT_BELOW_WATER_LEVEL",
    hint: "The payer's SponsorRegistry vault is below the chain water level W = M*G*maxGasPrice. Top up the vault or lower maxGasPrice.",
  },
  TX_SPONSOR_GASPRICE_TOO_HIGH: {
    code: "FEE_ABOVE_VAULT_CAP",
    hint: "maxFeePerGas is above the payer's registry gas-price cap (maxGasPriceOf). Lower the fee.",
  },
  TX_SPONSOR_WITHDRAW_PENDING: {
    code: "VAULT_WITHDRAWAL_PENDING",
    hint: "The payer has started a full exit from the registry; it sponsors nothing until it locks funds again.",
  },
  TX_GAS_PAYER_AUTH_NULL: {
    code: "PAYER_AUTH_MISSING",
    hint: "The payer has no code and payer_data carries no signature. An EOA payer must sign the payer digest.",
  },
  TX_DECODE_FAILED: {
    code: "ENCODING_REJECTED",
    hint: "The node could not decode the transaction. The usual cause is r or s encoded with leading zero bytes.",
  },
});
