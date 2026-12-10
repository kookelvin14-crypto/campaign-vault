# CampaignVault

Creator campaigns on Cardano. A brand locks a reward, an approver releases each milestone, and the creator claims. A protocol fee of 1.5% (bounded to 1–2% in the validator) is paid on every claim. After the deadline, unclaimed funds return to the brand.

**Team:** Frederick Koo, GitHub [@kookelvin14-crypto](https://github.com/kookelvin14-crypto), solo.

The repository was scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init) (`--contracts-library`, Aiken, MeshJS, Yaci DevKit). The gift-card example from that scaffold is still here and still tested. CampaignVault is the protocol built on top.

## Problem

Brands pay creators with invoices, spreadsheets, and trust. A creator who hits a milestone waits on a wire. A brand that over-funds a campaign has no automatic way to take the remainder back. CampaignVault puts the budget on-chain: the money is locked, the release needs the approver, the creator can claim without the brand being online, and the unused balance refunds itself after the deadline.

## How it works

1. The brand locks ADA at the campaign script with a deadline and an approver. A one-shot NFT identifies that pool.
2. The brand adds a creator. A receipt token is minted and an allocation UTxO holds that creator's share. It starts unapproved.
3. The approver signs. The allocation is marked approved and the funds stay put.
4. The creator claims before the deadline. They receive the reward minus the protocol fee, plus the receipt as proof of payment. The fee goes to the fee address baked into the script.
5. After the deadline the brand refunds whatever is still locked. Refunds pay no fee.

The whole validity range of a claim or an approval must sit before the deadline, and a refund's range must sit entirely after it. A claim without approval, a second claim, a short fee, or an early refund is rejected. While the contracts-library Settings flag `pause_protocol` is true, none of these spends succeed.

## Architecture

```
campaign-vault/
├── on-chain/          Aiken validators and their tests
├── off-chain/         MeshJS transaction builders, devnet tests, preprod deploy
├── frontend/          CIP-30 preprod app (Vite + React)
├── devnet/            Yaci DevKit smoke test from the scaffold
├── blueprint/         CIP-57 plutus.json
└── spec/              gift card (scaffold) and campaign-vault.md
```

| Piece | Role |
| --- | --- |
| `campaign` spend validator | Pool and allocations. Checks datum, redeemer, signatures, value, and the deadline. |
| `identity` minting policy | Campaign NFT and per-creator receipt tokens. Parameterized by the campaign script hash. |
| `CampaignVault` (MeshJS) | Builds lock, add, approve, claim, and refund transactions. |
| Frontend | Brand and creator flows against preprod, with a browser wallet. |

The design is written up in [spec/campaign-vault.md](spec/campaign-vault.md).

## contracts-library

CampaignVault composes [contracts-library](https://github.com/input-output-hk/contracts-library) rather than reimplementing its checks.

- `contracts_library/authorization.is_authorized` is the brand, approver, and creator check. A key must sign. A script authorizes by being withdrawn (withdraw-0), so the approver can be a multisig or another contract later.
- `protocol_settings.read` uses `contracts_library/settings/utils.get_settings_datum`. The campaign is parameterized by the Settings NFT and will not move while `pause_protocol` is true. The scaffold gift card reads the same flag.
- Deadlines use `interval.is_entirely_before` and `interval.is_entirely_after`, the same validity-range rule linear vesting uses for recovery.

The on-chain package is `input-output-hk/contracts-library-aiken` v0.1.0. The off-chain Settings deployment uses `@contracts-library/meshjs`.

## Business model

The protocol is paid when value moves to a creator, not when it is locked and not when it is refunded. The fee is `amount * fee_bps / 10_000`, rounded down, and `fee_bps` is a script parameter constrained to 100–200 (1–2%). The reference deployment uses 150 (1.5%). Brands cannot point the fee at themselves: the fee address is a parameter of the validator, checked exactly on the fee output.

A campaign that never pays a creator returns the full balance to the brand. Revenue scales with completed milestones. At 1.5%, a campaign that pays out 100,000 ADA earns the protocol 1,500 ADA.

## Run, test, deploy

Requirements: `just` >= 1.37, Aiken v1.1.24, Node.js 22, and (for the devnet tests) `yaci-devkit` (`npm install -g @bloxbean/yaci-devkit@0.12`).

```bash
just build          # Aiken blueprint, then the MeshJS library
just test           # Aiken tests, MeshJS tests, and the Yaci devnet end-to-end tests
just frontend       # build, then the preprod app on port 5173
just deploy-preprod # publish validators once the preprod wallet is funded
```

Aiken tests cover mint, add, approve, claim, the fee split, refunds, pause, a script approver, and a shared payout (double satisfaction), plus property tests that the fee conserves the reward and that receipt names change with the nonce. The devnet test locks a pool, rejects a claim before approval, approves, rejects a short fee, claims, rejects a second claim, rejects an early refund, and refunds a second pool after its deadline.

### Frontend

```bash
cp frontend/.env.example frontend/.env
# set VITE_BLOCKFROST_PROJECT_ID or VITE_PROVIDER=koios and VITE_KOIOS_TOKEN
just frontend
```

Open the printed local URL. Connect a CIP-30 wallet on **preprod**. The Brand tab locks funds, adds creators, approves, and refunds. The Creator tab claims an approved allocation. The provider key is read only from the environment. Do not commit `frontend/.env`.

### Preprod

`just deploy-preprod` reads `secrets/preprod.mnemonic` (gitignored), uses public Koios when no Blockfrost key is set, and writes [frontend/public/protocol.json](frontend/public/protocol.json). The fee is 150 basis points, paid to the operator address below. The same command then locked 250 tADA, added a 200 tADA creator allocation, approved it, and claimed it.

| What | Value |
| --- | --- |
| Operator / fee address | [`addr_test1qqs7z2whupymewp2fzc6kj39slrgc9256kz204dtsykykkuxvclfdvj6yguj5qxjjf5jhwdz52uj3gwcjh4reef3pmrqmz8rx9`](https://preprod.cardanoscan.io/address/addr_test1qqs7z2whupymewp2fzc6kj39slrgc9256kz204dtsykykkuxvclfdvj6yguj5qxjjf5jhwdz52uj3gwcjh4reef3pmrqmz8rx9) |
| Settings script hash and policy id | [`1f1b0682a3984cfbad5c5c92d64e0797386d5172de2db1c8cae02008`](https://preprod.cardanoscan.io/tokenPolicy/1f1b0682a3984cfbad5c5c92d64e0797386d5172de2db1c8cae02008) |
| Settings script address | [`addr_test1wq03kp5z5wvye7adt3wf94jwq7tnsm23wt0zmvwgetszqzq66zl3s`](https://preprod.cardanoscan.io/address/addr_test1wq03kp5z5wvye7adt3wf94jwq7tnsm23wt0zmvwgetszqzq66zl3s) |
| Settings token name | `73657474696e6773` (`settings`) |
| Campaign script hash | `fcd2c421ef7dbbbad5fae6ea38a3af14008f7675a9a56cc05cf3e6b2` |
| Campaign script address | [`addr_test1wr7d93ppaa7mhwk4ltnw5w9r4u2qprmkwk562mxqtne7dvs02w5xa`](https://preprod.cardanoscan.io/address/addr_test1wr7d93ppaa7mhwk4ltnw5w9r4u2qprmkwk562mxqtne7dvs02w5xa) |
| Identity policy id (receipt and campaign NFT) | [`c4e947036668d96c46bfb9bd1ea3d1b797fcd5026e04f7337656f280`](https://preprod.cardanoscan.io/tokenPolicy/c4e947036668d96c46bfb9bd1ea3d1b797fcd5026e04f7337656f280) |

The Settings validator is one script, so its hash and its NFT policy id are the same. The identity policy id is the hash of the minting policy reference script.

| Transaction | Hash |
| --- | --- |
| Settings launch | [`db34195873e7a552395d951666eae405fdebcfc5d142b7495452fdc712d22eec`](https://preprod.cardanoscan.io/transaction/db34195873e7a552395d951666eae405fdebcfc5d142b7495452fdc712d22eec) |
| Reference scripts (campaign hash `fcd2c421…`, identity policy `c4e94703…`, 30 tADA each) | [`62668bc847c51b08ff4db105341d3356be71626145f58925a30434b0ca6b03c0`](https://preprod.cardanoscan.io/transaction/62668bc847c51b08ff4db105341d3356be71626145f58925a30434b0ca6b03c0) |
| Smoke: lock 250 tADA | [`4a4bb5acf9d266e8c57ac85ff7b25b0e1c0d1d0a8037bbeed8f7df72d7fae31b`](https://preprod.cardanoscan.io/transaction/4a4bb5acf9d266e8c57ac85ff7b25b0e1c0d1d0a8037bbeed8f7df72d7fae31b) |
| Smoke: add creator, 200 tADA | [`76fb35cf668da958719d068859be99eb464cf1236984aed11fc40a062ec8bf3d`](https://preprod.cardanoscan.io/transaction/76fb35cf668da958719d068859be99eb464cf1236984aed11fc40a062ec8bf3d) |
| Smoke: approve | [`f8192e3d1a1f351868cc3212ba33a0b27ca2f3a74ca389d77c48eac68a6cf8ac`](https://preprod.cardanoscan.io/transaction/f8192e3d1a1f351868cc3212ba33a0b27ca2f3a74ca389d77c48eac68a6cf8ac) |
| Smoke: claim, 1.5% fee | [`c949a64f260247a852c83152fac1cf1506f7b794f7bb5b55d89efacba5fbcd4d`](https://preprod.cardanoscan.io/transaction/c949a64f260247a852c83152fac1cf1506f7b794f7bb5b55d89efacba5fbcd4d) |

## Security notes

Outputs that pay a creator, a fee, or a refund carry an inline datum tagged with that allocation's receipt (or the pool NFT). The validator requires the tag and the exact value, and the creator output must hold that one receipt and no other token of the identity policy. Two script inputs cannot be satisfied by one output. Continuing datums are reproduced; the only changes are the pool nonce and the approved flag. The Settings policy and token name, the fee address, and the fee rate come from script parameters, not from the datum.
