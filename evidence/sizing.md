# Sizing comparison: the same call signed two ways

Sender `0x2E9642dcA1302ACfAaF9f124382E9Ac67605AdF4`, sponsor `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`, target `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`. Both transactions are confirmed, in blocks 34948441 and 34948499.

| signing | gasLimit | maxFeePerGas (wei) | budget reserved (wei) | budget reserved (PHRS) | gas used | fee settled from the vault (wei) | reserved / settled | tx |
|---|---|---|---|---|---|---|---|---|
| default: gasLimit 150000, maxFeePerGas = eth_gasPrice (10000000000 wei) | 150000 | 10000000000 | 1500000000000000 | 0.0015 | 34266 | 34266000000000 | 43.8x | [`0xa4691aa3…`](https://atlantic.pharosscan.xyz/tx/0xa4691aa30390814c0f303cf215d16a73190c4baa5362e8e27e45941800caf848) |
| guarded: sized by the guard | 53476 | 1000000000 | 53476000000000 | 0.000053476 | 34266 | 34266000000000 | 1.6x | [`0xf8f6340b…`](https://atlantic.pharosscan.xyz/tx/0xf8f6340b2e55e0a9b4159c871c3e3ed55b501cc6f4caa51b735574e264621687) |

The default signing reserves **28.04x** the budget of the guarded one. A 0.01 PHRS budget covers 6 calls signed the default way and 186 signed the guarded way.

Both calls used the same gas and the sponsor's vault settled 34266000000000 and 34266000000000 wei for them. The sender's balance did not move in either.

| # | tx | block | kind | paid by | gas used / limit | fee settled (wei) | quota charged (wei) | sender budget before → after (wei) | sender Δ (wei) | vault Δ (wei) | vault settlement |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | [`0xa469…f848`](https://atlantic.pharosscan.xyz/tx/0xa4691aa30390814c0f303cf215d16a73190c4baa5362e8e27e45941800caf848) | 34948441 | SPONSORED_SUCCESS | 0xfa21…431B | 34266 / 150000 | 34266000000000 | 1500000000000000 | 19806524000000000 → 18306524000000000 | 0 | -34266000000000 | exact |
| 2 | [`0xf8f6…1687`](https://atlantic.pharosscan.xyz/tx/0xf8f6340b2e55e0a9b4159c871c3e3ed55b501cc6f4caa51b735574e264621687) | 34948499 | SPONSORED_SUCCESS | 0xfa21…431B | 34266 / 53476 | 34266000000000 | 53476000000000 | 18306524000000000 → 18253048000000000 | 0 | -34266000000000 | exact |
