# Boundary verification - dry run

- Network: Pharos Atlantic Testnet (chain 688689)
- Sponsor: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` (challenge), registry `0x6971878D08a820dCd2ac83a879752788aDE4F6C5`
- Sponsor policy read from chain: target `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, selector `0xa444f5e9`, gas cap 300000 per transaction
- Target: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, function `run(uint256)`
- Blocks: 34276814 to 34276814
- Result: predictions only, nothing was broadcast

## Initial snapshot (block 34276814)

| account | address | activated | nonce | balance (PHRS) | budget at sponsor (PHRS) | sponsor would pay now |
|---|---|---|---|---|---|---|
| A | `0x2E9642dcA1302ACfAaF9f124382E9Ac67605AdF4` | true | 1 | 0.019979 | 0.02 | yes |
| B | `0xD3b45328aa4F14BAcc96884d75A197AbAFA62a37` | true | 1 | 0.019979 | 0.01 | yes |
| C | `0xDB453B6Da0339B3caCa84A1794E818BddB64b0DD` | true | 1 | 0.019979 | 0.0 (never granted) | no |

Sponsor vault locked: 409.998869717 PHRS

## Cases

| case | sender | what was tried | guard predicted | chain result | as expected | A / B / C budget after (PHRS) |
|---|---|---|---|---|---|---|
| A1 | C | C claims A's identity through payerData | BLOCK: NOT_SPONSORED (POLICY_INSUFFICIENT_BUDGET, WILLPAY_REFUSED, QUOTA_EXHAUSTED) | not sent | - | 0.02 / 0.01 / 0.0 (block 34276843) |
| A2 | A | A points the sponsored call at a different target | BLOCK: NOT_SPONSORED (POLICY_WRONG_TARGET, WILLPAY_REFUSED) | not sent | - | 0.02 / 0.01 / 0.0 (block 34276849) |
| A3 | A | A calls a different function (ping()) on the permitted target | BLOCK: NOT_SPONSORED (POLICY_WRONG_SELECTOR, WILLPAY_REFUSED) | not sent | - | 0.02 / 0.01 / 0.0 (block 34276867) |
| A4 | A | A attaches a nonzero value (1 wei) | BLOCK: NOT_SPONSORED (BODY_WOULD_REVERT, POLICY_NONZERO_VALUE, WILLPAY_REFUSED) | not sent | - | 0.02 / 0.01 / 0.0 (block 34276871) |
| A5 | A | A sets gasLimit one above the sponsor's cap (300001) | BLOCK: NOT_SPONSORED (POLICY_GAS_LIMIT_TOO_HIGH, WILLPAY_REFUSED) | not sent | - | 0.02 / 0.01 / 0.0 (block 34276877) |
| B1 | A | A makes a valid sponsored call | SEND: SPONSORED_SUCCESS | not sent | - | 0.02 / 0.01 / 0.0 (block 34276893) |
| B2 | A | A makes a sponsored call that reverts in the application | BLOCK: SPONSORED_REVERT (BODY_WOULD_REVERT) | not sent | - | 0.02 / 0.01 / 0.0 (block 34276907) |
| B3 | A | A calls willPay directly in an ordinary self-paid transaction | n/a | not sent | - | 0.02 / 0.01 / 0.0 (block 34276913) |
| CTRL | B | B makes a valid sponsored call after all of the above | SEND: SPONSORED_SUCCESS | not sent | - | 0.02 / 0.01 / 0.0 (block 34276914) |

### Guard reasons

- **A1** checkPayment: InsufficientBudget. budget left 0 wei, this request reserves 55669000000000 wei (gasLimit x maxFeePerGas). Fix: this sender's remaining budget is below gasLimit x maxFeePerGas (a sender that was never granted has zero).
- **A2** checkPayment: WrongTarget. this call goes to 0x2E9642dcA1302ACfAaF9f124382E9Ac67605AdF4; the sponsor only pays for 0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983. Fix: the call must go to the sponsor's allowedTarget().
- **A3** checkPayment: WrongSelector. selector 0x5c36b186 is not the sponsored 0xa444f5e9. Fix: only the sponsor's allowedSelector() is paid for.
- **A4** the call reverts: reverted without a reason. If the sponsor accepts it, quota and gas are spent on a failed call.
- **A5** checkPayment: GasLimitTooHigh. gasLimit 300001 is above the sponsor's cap of 300000. Fix: lower gasLimit to at most the sponsor's maxGasLimitPerTx().
- **B2** the call reverts: custom error 0xaf458c07 (4 bytes). If the sponsor accepts it, quota and gas are spent on a failed call.

