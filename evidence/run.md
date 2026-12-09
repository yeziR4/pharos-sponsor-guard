# Boundary verification - on-chain run

- Network: Pharos Atlantic Testnet (chain 688689)
- Sponsor: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` (challenge), registry `0x6971878D08a820dCd2ac83a879752788aDE4F6C5`
- Sponsor policy read from chain: target `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, selector `0xa444f5e9`, gas cap 300000 per transaction
- Target: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, function `run(uint256)`
- Blocks: 34276966 to 34277399
- Result: 9/9 cases behaved as expected, 4/4 invariants hold

## Initial snapshot (block 34276966)

| account | address | activated | nonce | balance (PHRS) | budget at sponsor (PHRS) | sponsor would pay now |
|---|---|---|---|---|---|---|
| A | `0x2E9642dcA1302ACfAaF9f124382E9Ac67605AdF4` | true | 1 | 0.019979 | 0.02 | yes |
| B | `0xD3b45328aa4F14BAcc96884d75A197AbAFA62a37` | true | 1 | 0.019979 | 0.01 | yes |
| C | `0xDB453B6Da0339B3caCa84A1794E818BddB64b0DD` | true | 1 | 0.019979 | 0.0 (never granted) | no |

Sponsor vault locked: 409.998869717 PHRS

## Cases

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

### What each case showed

- **A1** included and declined: sender C paid the 29120000000000 wei fee itself, sponsor paid nothing, budgets of A, B and C unchanged
- **A2** included and declined: sender A paid the 27370000000000 wei fee itself, sponsor paid nothing, budgets of A, B and C unchanged
- **A3** included and declined: sender A paid the 27983000000000 wei fee itself, sponsor paid nothing, budgets of A, B and C unchanged
- **A4** included and declined: sender A paid the 27399000000000 wei fee itself, sponsor paid nothing, budgets of A, B and C unchanged
- **A5** included and declined: sender A paid the 28318000000000 wei fee itself, sponsor paid nothing, budgets of A, B and C unchanged
- **B1** SPONSORED_SUCCESS, fee 34266000000000 wei paid by the sponsor, A's budget down 53476000000000 wei
- **B2** SPONSORED_REVERT, fee 34233000000000 wei paid by the sponsor, A's budget down 80000000000000 wei
- **B3** SELF_PAID_WILLPAY, fee 36853000000000 wei paid by sender A, A's budget down 60000000000000 wei
- **CTRL** SPONSORED_SUCCESS, fee 34266000000000 wei paid by the sponsor, B's budget down 53476000000000 wei

## Fee attribution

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

| account | txs paid for | fees paid (wei) | quota charged (wei) |
|---|---|---|---|
| C | 1 | 29120000000000 | 0 |
| A | 5 | 147923000000000 | 60000000000000 |
| sponsor | 3 | 102765000000000 | 186952000000000 |

## Invariants

- holds: B's budget was untouched by everything A and C did: 10000000000000000 wei at block 34276966, 10000000000000000 wei just before B's own control transaction
- holds: A's budget fell by 193476000000000 wei, which equals the sum of the sponsor's own QuotaReserved logs for A's approved requests (193476000000000 wei); refused requests contributed 0
- holds: C had no budget before (0) and none after (0)
- holds: every sponsor-paid transaction left its sender's balance unchanged to the wei, and every sender-paid one cost its sender exactly gasUsed x effectiveGasPrice

## Final snapshot (block 34277399)

| account | address | activated | nonce | balance (PHRS) | budget at sponsor (PHRS) | sponsor would pay now |
|---|---|---|---|---|---|---|
| A | `0x2E9642dcA1302ACfAaF9f124382E9Ac67605AdF4` | true | 8 | 0.019831077 | 0.019806524 | yes |
| B | `0xD3b45328aa4F14BAcc96884d75A197AbAFA62a37` | true | 2 | 0.019979 | 0.009946524 | yes |
| C | `0xDB453B6Da0339B3caCa84A1794E818BddB64b0DD` | true | 2 | 0.01994988 | 0.0 (never granted) | no |

Sponsor vault locked: 409.998766952 PHRS

