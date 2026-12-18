# Submission proof

Pharos Sponsor Guard, Track 2 (Preflight Guard / Monitor). Pharos Atlantic Testnet, chain 688689.

- Sponsor: ChallengeSponsor `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- Target: ReferenceApp `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, `run(uint256)`
- **Account B control transaction:** [`0x17280c5f007724cbb6f2be024bb2c5180ca48833edc9980580302d4a0ceeb8e4`](https://atlantic.pharosscan.xyz/tx/0x17280c5f007724cbb6f2be024bb2c5180ca48833edc9980580302d4a0ceeb8e4) (sponsored success, B's balance unchanged)
- **Boundary A, identity and call isolation:** five on-chain receipts (A1 to A5)
- **Boundary B, fee attribution and quota accounting:** three on-chain receipts (B1 to B3)
- **Sizing comparison:** two more receipts from A on 2026-12-18, [`0xa469…f848`](https://atlantic.pharosscan.xyz/tx/0xa4691aa30390814c0f303cf215d16a73190c4baa5362e8e27e45941800caf848) and [`0xf8f6…1687`](https://atlantic.pharosscan.xyz/tx/0xf8f6340b2e55e0a9b4159c871c3e3ed55b501cc6f4caa51b735574e264621687): the same call reserves 28.04x the budget when signed with a 150 000 gas limit and the node's suggested 10 gwei fee
- No private keys or `.env` files are in this repository.

Re-check everything from public data, with no key and no transaction:

```bash
npm ci
npm test                        # 32 offline tests
npm run reproduce               # re-attributes all eleven transactions and compares with evidence/run.json and evidence/sizing.json
```

Run it again with accounts of your own (a starter-kit `.env` with `PRIVATE_KEY_A/B/C` works unchanged):

```bash
node --env-file=.env scripts/verify-boundaries.mjs               # dry run, sends nothing
node --env-file=.env scripts/verify-boundaries.mjs --broadcast   # nine transactions, writes evidence/run.md
```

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
