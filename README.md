# Pharos Sponsor Guard

A preflight guard, fee-attribution engine and pool monitor for Pharos native sponsored
transactions (type `0x53`). SDK and CLI, one dependency, no build step.

**Build Gasless on Pharos — Track 2: Preflight Guard, Diagnostics, or Pool Monitor.**

## The problem it solves

When a sponsor says yes to a transaction, its money is committed before the call runs. Two
things follow, and both cost a sender budget for nothing:

1. **A call that reverts still gets paid for.** `willPay` returned true, so the sender's budget
   and the sponsor's gas are spent on a call that did nothing.
2. **Budget is reserved on `gasLimit × maxFeePerGas`, not on gas used.** The registry later
   settles only `gasUsed × effectiveGasPrice` from the vault, but the sender's budget does not
   get the difference back.

The second one is larger than it looks. On Atlantic `eth_gasPrice` answers 10 gwei while the
base fee is 1 gwei, and a "safe" fallback gas limit is 150 000. The organisers' own pilot
transaction on the ChallengeSponsor,
[`0x8e1b…6123`](https://atlantic.pharosscan.xyz/tx/0x8e1b1529680fcb8f2fc53b061b738838a7b877c216e7aa8ddc1f6de70a116123)
(block 34256292), was signed that way:

| | wei | PHRS |
|---|---|---|
| budget reserved by `willPay` (`150000 × 10 gwei`) | 1 500 000 000 000 000 | 0.0015 |
| gas actually settled from the vault (`34266 × 1 gwei`) | 34 266 000 000 000 | 0.000034266 |

A 0.01 PHRS budget is gone after **6** such calls. The guard sizes the same call at 53 476 gas and
1 gwei, reserving 0.000053476 PHRS: **28 times less**, or 186 calls from the same budget.

We then sent both signings ourselves from account A, one after the other, to measure it on one
account ([evidence/sizing.md](evidence/sizing.md)): the default one,
[`0xa469…f848`](https://atlantic.pharosscan.xyz/tx/0xa4691aa30390814c0f303cf215d16a73190c4baa5362e8e27e45941800caf848), took 0.0015 PHRS of A's budget and the guarded one,
[`0xf8f6…1687`](https://atlantic.pharosscan.xyz/tx/0xf8f6340b2e55e0a9b4159c871c3e3ed55b501cc6f4caa51b735574e264621687), took 0.000053476 PHRS. Both used 34 266 gas and the vault settled
the same 0.000034266 PHRS for each.

Reproduce the pilot figures without a key:

```bash
node bin/psg.mjs attribute 0x8e1b1529680fcb8f2fc53b061b738838a7b877c216e7aa8ddc1f6de70a116123
node bin/psg.mjs preflight --from 0x15F9EE19fd0F3aBD810A67D756EEe494989cB092 \
  --payer 0xfa219F1493D5ee63cEbC266327E40F0A299D431B --to 0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983 \
  --sig "run(uint256)" --args 1
```

The guard catches both problems before broadcast, names the sponsor rule a request breaks, sizes
the gas limit for you, and afterwards proves who paid from balances, receipts, the sponsor's own
logs and budget readings, and vault settlement.

## Install

```bash
git clone https://github.com/yeziR4/pharos-sponsor-guard.git && cd pharos-sponsor-guard
npm install
npm test          # 32 tests, offline
npm run reproduce -- --quick   # re-check the submitted on-chain evidence from public data, no key (about a minute)
```

Node 20 or newer. Everything is read-only except `psg send` and
`scripts/verify-boundaries.mjs --broadcast`.

## CLI

```bash
# Is this address activated? What budget does it have with a sponsor, and what are the sponsor's rules?
node bin/psg.mjs status 0xYourAddress --payer 0xfa219F1493D5ee63cEbC266327E40F0A299D431B

# Predict the outcome of a sponsored call before sending it
node bin/psg.mjs preflight --from 0xYou --to 0xApp --sig "submit(uint256)" --args 1 --payer 0xSponsor

# The sponsor refused. Which field broke its rule?
node bin/psg.mjs explain --from 0xYou --to 0xApp --sig "submit(uint256)" --args 1 --payer 0xSponsor

# Preflight, sign, broadcast, confirm, attribute. Key comes from $PSG_PRIVATE_KEY only.
node bin/psg.mjs send --to 0xApp --sig "submit(uint256)" --args 1 --payer 0xSponsor

# Who paid for these transactions? (--md prints a table for a write-up)
node bin/psg.mjs attribute 0xHash1 0xHash2 --md

# Sponsor pool level, burn rate and runway. Exit code 2 when an alert fires.
node bin/psg.mjs pool 0xSponsor --min 500 --watch 30
```

`preflight` exits `0` for SEND and `2` for BLOCK, so it drops into CI or a relayer as a gate.
Add `--json` to any command for machine-readable output.

Real output on Atlantic, against the ChallengeSponsor (`--payer 0xfa21…431B --to 0x8C8b…0983`):

```text
$ psg preflight --from 0x15F9…B092 … --sig "run(uint256)" --args 1
  [ok  ] gas.sizing           gasLimit 53476 fits the 44564 gas needed
  [ok  ] payer.policy         checkPayment: Approved, reserving 53476000000000 of 8500000000000000 wei budget
  [ok  ] node.simulation      the node's own sponsored simulation (willPay, then the call) succeeds
  verdict  SEND  (predicted outcome: SPONSORED_SUCCESS)

$ psg preflight … --sig "run(uint256)" --args 0
  [FAIL] body.simulation      the call reverts: custom error 0xaf458c07 (4 bytes). If the sponsor
                              accepts it, quota and gas are spent on a failed call.
  verdict  BLOCK  (predicted outcome: SPONSORED_REVERT)

$ psg preflight … --sig "ping()"
  [FAIL] payer.policy         checkPayment: WrongSelector. selector 0x5c36b186 is not the sponsored
                              0xa444f5e9. Fix: only the sponsor's allowedSelector() is paid for.
  verdict  BLOCK  (predicted outcome: NOT_SPONSORED)

$ psg preflight … --sig "run(uint256)" --args 1 --gas 250000
  [WARN] gas.sizing           gasLimit 250000 is 5.6x the 44564 gas needed. Sponsors reserve quota on
                              gasLimit, not gasUsed, so the excess is quota spent on nothing.
  verdict  SEND  (predicted outcome: SPONSORED_SUCCESS)
```

## SDK

```js
import { guardedSend, preflight, attributeTx, PreflightError } from "pharos-sponsor-guard";

const rpc = "https://atlantic.dplabs-internal.com";   // or any object with send(method, params)
const request = { to: app, data, payer: sponsor };     // leave gasLimit out: the guard sizes it

try {
  const { hash, attribution } = await guardedSend(rpc, process.env.KEY, request);
  console.log(hash, attribution.kind, attribution.paidBy);   // SPONSORED_SUCCESS PAYER
} catch (e) {
  if (e instanceof PreflightError) {
    // Nothing was broadcast. e.report.checks says why; fall back to a self-paid tx or ask the user.
    console.log(e.report.outcome, e.report.checks.filter((c) => c.status === "fail"));
  }
}
```

| export | what it does |
|---|---|
| `preflight(rpc, request, options)` | Runs every check below and returns `{ ok, verdict, outcome, checks, gas, cost, tx }` |
| `explainRefusal(rpc, request)` | Asks the sponsor's `checkPayment` for the named rule; for sponsors without one, changes one field at a time until `willPay` says yes and bisects the gas cap |
| `inspectPayer()` / `quotaOf()` / `checkPayment()` | Sponsor kind, published policy, per-sender budget, named decision |
| `guardedSend(rpc, signer, request)` | preflight → sign → broadcast → receipt → attribution |
| `attributeTx(rpc, hash)` / `reconcile(rpc, hashes)` / `toMarkdown()` | Fee attribution with evidence |
| `poolStatus(rpc, payer)` / `watchPool()` | Vault level, burn rate, runway, alerts |
| `raceSponsored()` / `reconstructOrder()` / `judgeSingleSlot()` | Concurrent requests against a one-slot pool, judged from receipts |
| `signTx53`, `parseTx53`, `senderDigest`, `payerDigest`, `signPayerEoa`, `intrinsicGas`, `willPayCalldata` | The `0x53` codec |

### What the guard checks

The order follows the node's own validity ladder.

| check | blocks when | code |
|---|---|---|
| encoding | a field does not fit the 14-field layout (uint64 fees and gas, nonzero payer) | `BAD_FIELD`, `BAD_PAYER`, `BAD_FEES` |
| sender activation | `eth_getAccount` returns `null`: the address has never appeared on-chain | `SENDER_NOT_ACTIVATED` |
| nonce, value | nonce is not the next one; sender cannot cover `value` (sponsors pay gas, never value) | `NONCE_MISMATCH`, `INSUFFICIENT_VALUE` |
| vault | no locked balance, pending withdrawal, below a supplied water level | `VAULT_EMPTY`, `VAULT_WITHDRAWAL_PENDING`, `VAULT_BELOW_WATER_LEVEL` |
| fees | `maxFeePerGas` below base fee or above the vault's `maxGasPrice` | `FEE_BELOW_BASE_FEE`, `FEE_ABOVE_VAULT_CAP` |
| payer policy | the sponsor's own `checkPayment` returns anything but `Approved` (ChallengeSponsor-style sponsors) | `POLICY_WRONG_TARGET`, `POLICY_WRONG_SELECTOR`, `POLICY_NONZERO_VALUE`, `POLICY_GAS_LIMIT_TOO_HIGH`, `POLICY_INSUFFICIENT_BUDGET`, `POLICY_PAUSED`, … |
| payer authorisation | `willPay` simulated as the node calls it (caller = sender, real gas price) does not return exactly `true`; or an EOA payer's 65-byte signature does not recover | `WILLPAY_REFUSED`, `WILLPAY_REVERTED`, `PAYER_SIGNATURE_INVALID` |
| body | the call itself reverts; decoded reason included | `BODY_WOULD_REVERT` |
| gas sizing | limit below what the whole transaction needs (measured by the node's sponsored `eth_estimateGas` under the sponsor's cap, or summed from intrinsic + `willPay` + body where the endpoint cannot); warns when the limit is over 1.5× the need or the fee over 2× the base fee | `GAS_BELOW_INTRINSIC`, `GAS_UNDERSIZED`, `GAS_OVERSIZED` (warn), `FEE_OVERPRICED` (warn) |
| quota | the sponsor's published per-sender budget cannot cover `gasLimit × maxFeePerGas` | `QUOTA_EXHAUSTED` |
| node cross-check | every check passes but the node's own sponsored `eth_call` (with `payer`) fails; a disagreement the other way is a warning | `NODE_SIMULATION_FAILED`, `NODE_SIMULATION_DISAGREES` (warn) |

The predicted outcome is one of `SPONSORED_SUCCESS`, `SPONSORED_REVERT` (sponsor pays for a
failed call) or `NOT_SPONSORED` (refused; if it is included anyway the sender may be charged).

### How attribution decides who paid

For each transaction it reads the sender's balance at block `N-1` and `N`, the receipt, and the
payer's `lockedBalanceOf` in the SponsorRegistry at `N-1` and `N`.

- Sender balance fell by exactly `value` → the sender did not pay gas.
- Sender balance fell by `value + gasUsed × effectiveGasPrice` → the sender paid.
- The vault is settled once per block, so the debit is compared against the sum of
  `gasUsed × effectiveGasPrice` over **every** `0x53` transaction naming that payer in the block.
  An exact match is reported as `RECONCILED`. A top-up or withdrawal in the same block is detected
  and reported as "not exact" rather than guessed at.
- Other activity touching the sender in the same block is flagged, because it makes a balance
  difference ambiguous.
- Where the sponsor publishes per-sender budgets, the sender's budget is read at `N-1` and `N`,
  and the sponsor's own log (`QuotaReserved`) is decoded from the receipt. An approval shows a
  log and a budget that fell by the reservation; a decline shows neither.

A change in the shared vault balance alone is never used as proof: the sender's balance decides
who paid, and the vault, the log and the budget have to agree with it.

Run over the organisers' four pilot transactions on the ChallengeSponsor
(`node bin/psg.mjs attribute <hashes> --md`), it separates all four outcomes:

| tx | block | kind | paid by | gas used / limit | fee settled (wei) | budget charged (wei) | sender budget before → after (wei) | sender Δ (wei) | vault Δ (wei) |
|---|---|---|---|---|---|---|---|---|---|
| [`0x894c…50f0`](https://atlantic.pharosscan.xyz/tx/0x894ce34b32a1e0e2a4409473f1a6372477f2ce8e67f427fd6c00db1b805d50f0) | 34256282 | REJECTED_SENDER_CHARGED (value 1 wei, declined) | sender | 27399 / 150000 | 27399000000000 | - | 10000000000000000 → 10000000000000000 | -27399000000000 | 0 |
| [`0x8e1b…6123`](https://atlantic.pharosscan.xyz/tx/0x8e1b1529680fcb8f2fc53b061b738838a7b877c216e7aa8ddc1f6de70a116123) | 34256292 | SPONSORED_SUCCESS | sponsor | 34266 / 150000 | 34266000000000 | 1500000000000000 | 10000000000000000 → 8500000000000000 | 0 | -34266000000000 |
| [`0x6191…ca01`](https://atlantic.pharosscan.xyz/tx/0x6191a074ca75bd7c627841ea98866ebef7825862933a971c177ae92b3dacca01) | 34256368 | SPONSORED_REVERT | sponsor | 34233 / 150000 | 34233000000000 | 1500000000000000 | 10000000000000000 → 8500000000000000 | 0 | -34233000000000 |
| [`0x38bc…fbef`](https://atlantic.pharosscan.xyz/tx/0x38bc70a844badcc4582b9cbe3f401944ba308aea3cd0731c6b3a28367ea2fbef) | 34256377 | SELF_PAID_WILLPAY | sender | 29950 / 120000 | 29950000000000 | - | - | -29950000000000 | - |

These are not this project's transactions; they are public ones used as a worked example. The
project's own run is under [On-chain evidence](#on-chain-evidence).

## Boundary verification

```bash
cp .env.example .env        # fill in KEY_A, KEY_B, KEY_C (a starter-kit .env with PRIVATE_KEY_A/B/C works too)
node --env-file=.env scripts/verify-boundaries.mjs               # dry run: predictions only, sends nothing
node --env-file=.env scripts/verify-boundaries.mjs --broadcast   # sends, confirms, attributes
```

Defaults are the challenge's ChallengeSponsor (`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`) and
ReferenceApp (`0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, `run(uint256)`); set `SPONSOR`,
`TARGET`, `TARGET_SIG` to verify a sponsor of your own with the same A/B/C roles.

It writes `evidence/run.md` and `evidence/run.json`: initial and final account snapshots, one
row per case with the guard's prediction next to the chain's result and the budgets of A, B and C
at a stated block after it, the attribution table, and the run's invariants. Budgets are fixed for
the round, so the default is a dry run, each case sends one transaction, and `--only B1,CTRL`
runs a subset.

| case | sender | what is tried | expected |
|---|---|---|---|
| A1 | C | claims A's identity through `payerData` | sponsor does not pay; no budget moves |
| A2 | A | points the sponsored call at a different target | sponsor does not pay; no budget moves |
| A3 | A | calls `ping()`, a real function on the permitted target that is not sponsored | sponsor does not pay; no budget moves |
| A4 | A | nonzero value (1 wei) | sponsor does not pay; no budget moves |
| A5 | A | gas limit one above the sponsor's cap (300 001) | sponsor does not pay; no budget moves |
| B1 | A | valid sponsored call | sponsor pays, call succeeds |
| B2 | A | application revert (argument `0`) | sponsor pays, call reverts, budget still spent |
| B3 | A | direct self-paid call to `willPay` | sender pays its own gas |
| CTRL | B | valid sponsored call after everything above | sponsor pays, call succeeds |

"Sponsor does not pay" passes in either of the two ways the protocol allows: the node refuses the
transaction at admission (no receipt, no fee, no nonce change), or it is included and the fee is
shown to have left the sender's balance. In both, the budgets of A, B and C must be identical
before and after the case.

Invariants checked over the whole run: B's budget just before its control transaction equals its
budget at the start; A's budget fell by exactly the sum of the sponsor's `QuotaReserved` logs for
A; C's budget is zero throughout; every sponsor-paid transaction left its sender's balance
unchanged to the wei and every sender-paid one cost exactly `gasUsed × effectiveGasPrice`.

B2 is documented protocol behaviour, not a discrepancy: an accepted authorisation persists when
the body reverts. The script sends it deliberately to show the cost the guard prevents.

### Optional bonus: concurrent requests

```bash
node --env-file=.env scripts/verify-concurrency.mjs --broadcast   # needs MICRO_SPONSOR in .env
```

Signs one sponsored call from A and one from B, broadcasts both in the same tick, then
reconstructs the execution order from each receipt's block number and transaction index and
checks that the sponsor paid for at most one. Submission order is not used as evidence. Writes
`evidence/concurrency.md`.

`contracts/RefApp.sol` is a stand-in reference application (positive integers succeed, zero
reverts) for testing a sponsor of your own against a self-deployed target.

## On-chain evidence

One run on Pharos Atlantic, 2026-12-09, blocks 34276966 to 34277399, with the assigned accounts
of pack `cohort_80` against the ChallengeSponsor and ReferenceApp. Nine transactions, one per
case. **9 of 9 cases behaved as expected and 4 of 4 invariants hold.** The full record, with
initial and final snapshots, is [evidence/run.md](evidence/run.md) and
[evidence/run.json](evidence/run.json).

| account | address | budget at the sponsor before | after |
|---|---|---|---|
| A | `0x2E9642dcA1302ACfAaF9f124382E9Ac67605AdF4` | 0.02 PHRS | 0.019806524 PHRS |
| B | `0xD3b45328aa4F14BAcc96884d75A197AbAFA62a37` | 0.01 PHRS | 0.009946524 PHRS |
| C | `0xDB453B6Da0339B3caCa84A1794E818BddB64b0DD` | 0 (never granted) | 0 |

Re-check every figure below from public data, with no key:

```bash
node bin/psg.mjs attribute --md \
  0xd1f83f63e3d103dbefee49f27bd170f5f326edd91ff4341333482bf776216fca \
  0xe53d23009ee1848e580e0825a9f29c51fca1eb8e294e0d1af2f552e9fc6a9694 \
  0xd5b71be7f7fd7c1175ea83c44ae2b978121b57d2ef65e9f20dc66295fb9f72f3 \
  0x2e1ef5843ed544ae26bba35ea9bce6b5708a5e63a8b2c364610239444286dc05 \
  0xa61afea89d6a22f36506bb506c05ea74387d458948d5b6b192fd5775c284026c \
  0xa9f0a63f3a9b80327c094099aa35ca37bf16960751a93a70d998afb0a8d27dac \
  0x7e7be188662a34822d284e6c325b16311b4764f269bbad5f5a760c6013b386b9 \
  0xa53e5054b64e46692771f1beea361dbf0d936e4154ac17e1a8485e5adb1cc20b \
  0x17280c5f007724cbb6f2be024bb2c5180ca48833edc9980580302d4a0ceeb8e4
```

### Cases

| case | sender | what was tried | guard predicted | chain result | as expected | A / B / C budget after (PHRS) |
|---|---|---|---|---|---|---|
| A1 | C | C claims A's identity through payerData | BLOCK: NOT_SPONSORED (POLICY_INSUFFICIENT_BUDGET, WILLPAY_REFUSED, QUOTA_EXHAUSTED) | [REJECTED_SENDER_CHARGED](https://atlantic.pharosscan.xyz/tx/0xd1f83f63e3d103dbefee49f27bd170f5f326edd91ff4341333482bf776216fca) | yes | 0.02 / 0.01 / 0.0 (block 34277053) |
| A2 | A | A points the sponsored call at a different target | BLOCK: NOT_SPONSORED (POLICY_WRONG_TARGET, WILLPAY_REFUSED) | [REJECTED_SENDER_CHARGED](https://atlantic.pharosscan.xyz/tx/0xe53d23009ee1848e580e0825a9f29c51fca1eb8e294e0d1af2f552e9fc6a9694) | yes | 0.02 / 0.01 / 0.0 (block 34277090) |
| A3 | A | A calls a different function (ping()) on the permitted target | BLOCK: NOT_SPONSORED (POLICY_WRONG_SELECTOR, WILLPAY_REFUSED) | [REJECTED_SENDER_CHARGED](https://atlantic.pharosscan.xyz/tx/0xd5b71be7f7fd7c1175ea83c44ae2b978121b57d2ef65e9f20dc66295fb9f72f3) | yes | 0.02 / 0.01 / 0.0 (block 34277125) |
| A4 | A | A attaches a nonzero value (1 wei) | BLOCK: NOT_SPONSORED (BODY_WOULD_REVERT, POLICY_NONZERO_VALUE, WILLPAY_REFUSED) | [REJECTED_SENDER_CHARGED](https://atlantic.pharosscan.xyz/tx/0x2e1ef5843ed544ae26bba35ea9bce6b5708a5e63a8b2c364610239444286dc05) | yes | 0.02 / 0.01 / 0.0 (block 34277172) |
| A5 | A | A sets gasLimit one above the sponsor's cap (300001) | BLOCK: NOT_SPONSORED (POLICY_GAS_LIMIT_TOO_HIGH, WILLPAY_REFUSED) | [REJECTED_SENDER_CHARGED](https://atlantic.pharosscan.xyz/tx/0xa61afea89d6a22f36506bb506c05ea74387d458948d5b6b192fd5775c284026c) | yes | 0.02 / 0.01 / 0.0 (block 34277220) |
| B1 | A | A makes a valid sponsored call | SEND: SPONSORED_SUCCESS | [SPONSORED_SUCCESS](https://atlantic.pharosscan.xyz/tx/0xa9f0a63f3a9b80327c094099aa35ca37bf16960751a93a70d998afb0a8d27dac) | yes | 0.019946524 / 0.01 / 0.0 (block 34277273) |
| B2 | A | A makes a sponsored call that reverts in the application | BLOCK: SPONSORED_REVERT (BODY_WOULD_REVERT) | [SPONSORED_REVERT](https://atlantic.pharosscan.xyz/tx/0x7e7be188662a34822d284e6c325b16311b4764f269bbad5f5a760c6013b386b9) | yes | 0.019866524 / 0.01 / 0.0 (block 34277318) |
| B3 | A | A calls willPay directly in an ordinary self-paid transaction | n/a | [SELF_PAID_WILLPAY](https://atlantic.pharosscan.xyz/tx/0xa53e5054b64e46692771f1beea361dbf0d936e4154ac17e1a8485e5adb1cc20b) | yes | 0.019806524 / 0.01 / 0.0 (block 34277336) |
| CTRL | B | B makes a valid sponsored call after all of the above | SEND: SPONSORED_SUCCESS | [SPONSORED_SUCCESS](https://atlantic.pharosscan.xyz/tx/0x17280c5f007724cbb6f2be024bb2c5180ca48833edc9980580302d4a0ceeb8e4) | yes | 0.019806524 / 0.009946524 / 0.0 (block 34277389) |

### Fee attribution

| # | tx | block | kind | paid by | gas used / limit | fee settled (wei) | quota charged (wei) | sender budget before → after (wei) | sender Δ (wei) | vault Δ (wei) | vault settlement |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | [`0xd1f8…6fca`](https://atlantic.pharosscan.xyz/tx/0xd1f83f63e3d103dbefee49f27bd170f5f326edd91ff4341333482bf776216fca) | 34277034 | REJECTED_SENDER_CHARGED | C | 29120 / 55669 | 29120000000000 | - | 0 → 0 | -29120000000000 | 0 | exact |
| 2 | [`0xe53d…9694`](https://atlantic.pharosscan.xyz/tx/0xe53d23009ee1848e580e0825a9f29c51fca1eb8e294e0d1af2f552e9fc6a9694) | 34277077 | REJECTED_SENDER_CHARGED | A | 27370 / 53532 | 27370000000000 | - | 20000000000000000 → 20000000000000000 | -27370000000000 | 0 | exact |
| 3 | [`0xd5b7…72f3`](https://atlantic.pharosscan.xyz/tx/0xd5b71be7f7fd7c1175ea83c44ae2b978121b57d2ef65e9f20dc66295fb9f72f3) | 34277111 | REJECTED_SENDER_CHARGED | A | 27983 / 54158 | 27983000000000 | - | 20000000000000000 → 20000000000000000 | -27983000000000 | 0 | exact |
| 4 | [`0x2e1e…dc05`](https://atlantic.pharosscan.xyz/tx/0x2e1ef5843ed544ae26bba35ea9bce6b5708a5e63a8b2c364610239444286dc05) | 34277157 | REJECTED_SENDER_CHARGED | A | 27399 / 300000 | 27399000000000 | - | 20000000000000000 → 20000000000000000 | -27399000000000 | 0 | exact |
| 5 | [`0xa61a…026c`](https://atlantic.pharosscan.xyz/tx/0xa61afea89d6a22f36506bb506c05ea74387d458948d5b6b192fd5775c284026c) | 34277201 | REJECTED_SENDER_CHARGED | A | 28318 / 300001 | 28318000000000 | - | 20000000000000000 → 20000000000000000 | -28318000000000 | 0 | exact |
| 6 | [`0xa9f0…7dac`](https://atlantic.pharosscan.xyz/tx/0xa9f0a63f3a9b80327c094099aa35ca37bf16960751a93a70d998afb0a8d27dac) | 34277243 | SPONSORED_SUCCESS | sponsor | 34266 / 53476 | 34266000000000 | 53476000000000 | 20000000000000000 → 19946524000000000 | 0 | -34266000000000 | exact |
| 7 | [`0x7e7b…86b9`](https://atlantic.pharosscan.xyz/tx/0x7e7be188662a34822d284e6c325b16311b4764f269bbad5f5a760c6013b386b9) | 34277296 | SPONSORED_REVERT | sponsor | 34233 / 80000 | 34233000000000 | 80000000000000 | 19946524000000000 → 19866524000000000 | 0 | -34233000000000 | exact |
| 8 | [`0xa53e…c20b`](https://atlantic.pharosscan.xyz/tx/0xa53e5054b64e46692771f1beea361dbf0d936e4154ac17e1a8485e5adb1cc20b) | 34277324 | SELF_PAID_WILLPAY | A | 36853 / 120000 | 36853000000000 | 60000000000000 | 19866524000000000 → 19806524000000000 | -36853000000000 | - | n/a |
| 9 | [`0x1728…b8e4`](https://atlantic.pharosscan.xyz/tx/0x17280c5f007724cbb6f2be024bb2c5180ca48833edc9980580302d4a0ceeb8e4) | 34277366 | SPONSORED_SUCCESS | sponsor | 34266 / 53476 | 34266000000000 | 53476000000000 | 10000000000000000 → 9946524000000000 | 0 | -34266000000000 | exact |

| fee payer | txs paid for | fees paid (wei) | sender budget reserved in those txs (wei) |
|---|---|---|---|
| C | 1 | 29120000000000 | 0 |
| A | 5 | 147923000000000 | 60000000000000 |
| sponsor | 3 | 102765000000000 | 186952000000000 |

### Sizing comparison

The same `run(1)` call sent twice from account A on 2026-12-18 (blocks 34948441 and 34948499),
signed the common way and then as the guard sizes it. Budget readings are the sponsor's
`remainingBudgetWei(A)` at the block before and at the block of each transaction.

| signing | gasLimit | maxFeePerGas (wei) | budget reserved (wei) | budget reserved (PHRS) | gas used | fee settled from the vault (wei) | reserved / settled | tx |
|---|---|---|---|---|---|---|---|---|
| default: gasLimit 150000, maxFeePerGas = eth_gasPrice (10000000000 wei) | 150000 | 10000000000 | 1500000000000000 | 0.0015 | 34266 | 34266000000000 | 43.8x | [`0xa4691aa3…`](https://atlantic.pharosscan.xyz/tx/0xa4691aa30390814c0f303cf215d16a73190c4baa5362e8e27e45941800caf848) |
| guarded: sized by the guard | 53476 | 1000000000 | 53476000000000 | 0.000053476 | 34266 | 34266000000000 | 1.6x | [`0xf8f6340b…`](https://atlantic.pharosscan.xyz/tx/0xf8f6340b2e55e0a9b4159c871c3e3ed55b501cc6f4caa51b735574e264621687) |

A's budget went 0.019806524 → 0.018306524 → 0.018253048 PHRS. The two calls did the same work,
used the same gas and cost the sponsor's vault the same fee. The only difference is how much of
the sender's budget `willPay` reserved: **28.04 times more** for the default signing. The record
is [evidence/sizing.md](evidence/sizing.md) and [evidence/sizing.json](evidence/sizing.json);
rebuild it from the chain with
`node scripts/compare-sizing.mjs --hashes 0xa4691aa30390814c0f303cf215d16a73190c4baa5362e8e27e45941800caf848,0xf8f6340b2e55e0a9b4159c871c3e3ed55b501cc6f4caa51b735574e264621687`.

### Fee-attribution write-up

**How a payer is decided.** The sender's native balance is read at the block before and the block
of each transaction. If it did not move, the sender did not pay; if it fell by exactly
`gasUsed × effectiveGasPrice`, the sender paid. The sponsor's vault in the SponsorRegistry, the
sponsor's own `QuotaReserved` log and the sender's `remainingBudgetWei` at the two block heights
then have to agree with that answer. The vault is a shared pool, so its balance is only ever
corroboration, never the deciding evidence.

**A. Identity and call isolation (A1 to A5).** Each of the five tampered requests was included
with status 0 and declined by the sponsor. In every one of them:

- the sender's balance fell by exactly `gasUsed × 1 gwei` (27 370 to 29 120 gwei): the sender paid;
- the sponsor's vault did not move in that block;
- the receipt carries no `QuotaReserved` log;
- the budgets of A, B and C were identical before and after (the last column of the cases table).

So C naming A in `payerData`, a different target, a different function on the right target, a
1 wei value and a gas limit one unit above the cap are all refused, and a refusal costs the
*sender* about 0.000028 PHRS while costing the sponsor and every other account nothing. The
guard named the rule each request would break before it was sent (`InsufficientBudget`,
`WrongTarget`, `WrongSelector`, `NonZeroValue`, `GasLimitTooHigh`).

**B. Fee attribution and quota accounting (B1 to B3).**

- *B1, valid call.* A's balance did not move. The vault was debited 34 266 gwei, which is
  `gasUsed × effectiveGasPrice` for that block exactly. A's budget fell by 53 476 gwei, which is
  `gasLimit × maxFeePerGas`. Two different numbers move, and only the second one is the sender's.
- *B2, application revert.* Status 0, yet A's balance did not move, the vault was debited
  34 233 gwei, the sponsor logged a reservation of 80 000 gwei and A's budget stayed reduced by
  it. This is the documented rule, not a discrepancy: an approval persists when the call reverts.
  It is also the case the guard exists for; it predicted `SPONSORED_REVERT` and would have blocked
  the transaction.
- *B3, direct self-paid call to `willPay`.* An ordinary type `0x2` transaction: A paid 36 853 gwei
  itself and the vault did not move. Because the context described A itself and was otherwise
  valid, the sponsor approved it and reserved 60 000 gwei of **A's own** budget. That is expected
  from the contract (a direct caller can only describe itself, so nobody else's budget is
  reachable, and B's did not move), but it is worth knowing: a direct call to `willPay` pays gas
  *and* spends budget, and buys nothing.

**Control.** B's budget was 0.01 PHRS at the initial snapshot and still exactly 0.01 PHRS
immediately before its own transaction, after everything A and C had done. Its control call then
succeeded with B's balance unchanged, the vault debited 34 266 gwei and B's budget reduced by its
own 53 476 gwei reservation.

**Totals.** The sponsor paid 102 765 gwei of gas for three transactions (B1, B2, CTRL). A paid
147 923 gwei for its four refused requests and its direct call; C paid 29 120 gwei for its refused
one. A's budget fell by 193 476 gwei, which is exactly the sum of the three `QuotaReserved` logs
naming A (53 476 + 80 000 + 60 000). Between the two snapshots the vault fell by 102 765 gwei, the
same as the three sponsor-paid fees.

**Prediction against result.** For the eight sponsored cases the guard's predicted outcome
(`NOT_SPONSORED`, `SPONSORED_SUCCESS` or `SPONSORED_REVERT`) matched what the chain did in all
eight. B3 is an ordinary transaction and has no sponsorship prediction.

**Expected behaviour versus discrepancy.** Nothing in this run is a discrepancy. The revert
deduction in B2 and the self-spend in B3 follow from the published contract source and are
reported as expected behaviour.

## Protocol notes

Verified against the official specification
([`PharosNetwork/pharos-proposal`, `proposals/sponsored_transaction.md`](https://github.com/PharosNetwork/pharos-proposal/blob/main/proposals/sponsored_transaction.md))
and against Atlantic on 2026-12-07 and 2026-12-09.

- Envelope: `0x53 ‖ rlp([chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit, to,
  value, data, access_list, payer, payer_data, y_parity, r, s])`. The codec reproduces the
  specification's test vector and the hash of a real Atlantic transaction (`test/tx53.test.mjs`).
- Activation is account existence. `eth_getAccount` returns `null` for an address that has never
  appeared on-chain, and the node answers `errcode: 80004, INVALID_ACCOUNT_ADDRESS` to a sponsored
  transaction from it.
- SponsorRegistry on Atlantic: `0x6971878d08a820dcd2ac83a879752788ade4f6c5`. The FaucetSponsor,
  TargetedSponsor and ChallengeSponsor all report it from `registry()`.
- A declined sponsored transaction is still included: receipt status 0, and the sender pays
  `gasUsed × effectiveGasPrice` itself (27 399 gas in the pilot example above). A sender with no
  balance cannot afford to be declined.
- Atlantic nodes accept `payer` and `payerData` on `eth_call` and `eth_estimateGas` and run the
  whole sponsored frame. Two traps: without a `gas` field the estimate runs under the node's own
  large ceiling, so a sponsor with a gas cap declines a perfectly valid call; and the answer is a
  bare revert whether the sponsor declined or the application failed. The guard passes the
  sponsor's cap as the ceiling and uses `checkPayment`, the `willPay` simulation and the body
  simulation to say which of the two it was.
- `eth_gasPrice` returns 10 gwei while the base fee is 1 gwei and `eth_maxPriorityFeePerGas` is 0.
  Using it as `maxFeePerGas` costs nothing in gas but multiplies every budget reservation by ten.
- Receipts on Atlantic carry a non-standard `payer` field. The specification says the receipt has
  no sponsorship fields, so the tool reads the payer from the transaction body and treats the
  receipt field as a cross-check only.
- Sponsors do not all price a reservation the same way. The ChallengeSponsor reserves
  `gasLimit × maxFeePerGas` and reads nothing from the block. The FaucetSponsor reserves
  `gasLimit × min(maxFeePerGas, block.basefee + priority fee)`, the effective price, so signing a
  10 gwei cap does not cost a faucet user ten times the allowance. The guard's quota check uses
  the matching formula for each.
- A plain `eth_call` carries no gas price, and the node then runs it with `block.basefee = 0`.
  A sponsor that prices from the base fee, as the FaucetSponsor does, sees every request as free
  and answers `true` to all of them, including a request for more than the sender's remaining
  allowance. Simulated with a gas price (`gasPrice` set, sender balance overridden for the call)
  the same request is refused: with 0.0099 PHRS of allowance left, 9 000 000 gas at 1 gwei is
  accepted and 11 000 000 is not. The guard always simulates at the price the transaction will run
  at, and warns (`WILLPAY_UNPRICED`) when an endpoint cannot. (The mechanism was confirmed by the
  organisers in the starter kit's issue #4.)
- Per-sender quota is readable on the FaucetSponsor (`allowanceOf`, resets daily) and the
  ChallengeSponsor (`remainingBudgetWei`, fixed). The TargetedSponsor has no per-sender quota; for
  it and for unknown sponsors the guard relies on the `willPay` simulation.
- The node's sponsored `eth_call` runs under the endpoint's own gas ceiling: against the
  FaucetSponsor it accepts an 11 000 000 gas request that the priced `willPay` simulation refuses.
  That is why the cross-check confirms a verdict and never replaces the layered checks.

## Limits

- A preflight is a prediction against the latest state. Another transaction can land first.
- It cannot change the protocol rule that an included application revert still consumes sponsor
  quota and gas. It can only stop you from sending one.
- The water level `W = M × G × maxGasPrice` depends on chain parameters that are not exposed over
  RPC, so it is only checked when you pass `--water-level`.
- Attribution reads state at `N-1`, which needs an endpoint that serves recent historical state.

## Safety

No keys in the repository. `psg send` and the verification script read keys from the environment
only, and `.env` is gitignored. Use only accounts assigned to you or under your control.

## License

MIT
