# CampaignVault

Brands pay creators for campaigns without handing over the budget on trust. CampaignVault locks the reward on Cardano. An approver releases each milestone, the creator claims, and a 1.5% protocol fee is paid on the claim. After the deadline, unclaimed ADA returns to the brand.

**Team:** [Frederick Koo (@ledumkelvin), Founder & Builder](https://x.com/ledumkelvin). GitHub: [@kookelvin14-crypto](https://github.com/kookelvin14-crypto).

The repository was scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init) (`--contracts-library`, Aiken, MeshJS, Yaci DevKit). The gift-card example from that scaffold is still built and tested. CampaignVault is the protocol added on top. What came from the scaffold, and what was written for this hackathon, is listed under [Pre-existing and open-source components](#pre-existing-and-open-source-components).

![Browse campaigns on preprod](docs/browse.png)

## Problem

A brand that wants to pay a creator usually sends an invoice, waits, and hopes. The creator has no guarantee the budget is reserved. The brand has no automatic way to take unused funds back. CampaignVault is the escrow: the money sits in a script, a named approver has to release it, and the deadline refunds whatever was never claimed.

## How it works

1. The brand locks ADA with a deadline and an approver. A one-shot NFT identifies that pool.
2. The brand adds a creator. A receipt token is minted and an allocation UTxO holds that creator's share. It starts unapproved.
3. The approver signs. The allocation is marked approved and the funds stay put.
4. The creator claims before the deadline. They receive the reward minus the protocol fee, plus the receipt. The fee goes to the fee address baked into the script.
5. After the deadline the brand refunds whatever is still locked. Refunds pay no fee.

A claim or an approval is valid only when the whole validity range sits before the deadline. A refund is valid only when the range sits entirely after it. A claim without approval, a second claim, a short fee, or an early refund is rejected. While the contracts-library Settings flag `pause_protocol` is true, none of these spends succeed.

## Architecture

```mermaid
flowchart LR
  Brand["Brand wallet"] -->|lock, add creator, refund| Campaign["campaign spend script"]
  Approver["Approver wallet"] -->|approve| Campaign
  Creator["Creator wallet"] -->|claim| Campaign
  Campaign -->|1.5 percent fee| Fee["Fee address"]
  Campaign -->|mint or burn NFT and receipt| Identity["identity minting policy"]
  Settings["Settings UTxO"] -.->|pause flag, reference input| Campaign
```

```
campaign-vault/
├── on-chain/     Aiken validators and tests
├── off-chain/    MeshJS builders, devnet tests, preprod deploy
├── frontend/     Vite app for preprod
├── devnet/       Yaci DevKit smoke test from the scaffold
├── blueprint/    CIP-57 plutus.json
├── docs/         Frontend screenshots and the pitch PDF
└── spec/         gift card and campaign-vault.md
```

CampaignVault uses [contracts-library](https://github.com/input-output-hk/contracts-library) for the checks that are easy to get wrong.

- `contracts_library/authorization.is_authorized` is the brand, approver, and creator check. A key must sign. A script authorizes by being withdrawn, so a later approver can be a multisig.
- `protocol_settings.read` uses `get_settings_datum`. The campaign is parameterized by the Settings NFT and refuses to move while `pause_protocol` is true. The scaffold gift card reads the same flag.
- Deadlines use `interval.is_entirely_before` and `interval.is_entirely_after`, the same validity-range rule linear vesting uses for recovery.

On-chain package: `input-output-hk/contracts-library-aiken` v0.1.0. Settings deployment: `@contracts-library/meshjs`. The design notes are in [spec/campaign-vault.md](spec/campaign-vault.md).

## Validators and redeemers

`campaign` is the spending validator for the pool and every allocation. Parameters: Settings policy id, Settings token name, fee address, fee in basis points (150 on preprod).

| Redeemer | Who signs | What it checks |
| --- | --- | --- |
| `AddCreator` | Brand | Before the deadline, not paused, mints one receipt, splits the reward onto a new unapproved allocation, keeps the NFT in the pool. |
| `Approve` | Approver | Before the deadline, not paused, same value, sets `approved`. |
| `Claim` | Creator | Approved, before the deadline, not paused. Creator output gets `amount - fee` and the receipt. Fee output is exactly the fee, paid to the parameter address. |
| `RefundPool` | Brand | Entirely after the deadline. Burns the NFT and pays the remaining ADA to the brand. |
| `RefundAllocation` | Brand | Entirely after the deadline. Burns the receipt and pays the full amount, with no fee. |

`identity` is the minting policy, parameterized by the campaign script hash.

| Redeemer | Effect |
| --- | --- |
| `MintCampaign` | One NFT, name is blake2b-256 of the seed output reference. The seed must be spent and the pool output must sit at the campaign script. |
| `MintReceipt` | One receipt while a pool of this policy is spent. The name is blake2b-256 of the NFT name, the nonce, and the creator. |
| `BurnReceipt` / `BurnCampaign` | Burn one token that an input at the campaign script still holds. A receipt already paid to a creator cannot be burned. |

## Security

Payout outputs carry an inline datum tagged with that allocation's receipt, or with the pool NFT on a pool refund. The validator checks the tag and the exact value. The creator output must hold that one receipt and no other token of the identity policy, so two script inputs cannot share one payout. Continuing datums are copied field by field. Only the pool nonce and the approved flag change. The Settings identity, the fee address, and the fee rate are script parameters, not datum fields a brand can rewrite. The fee is `amount * fee_bps / 10_000`, rounded down, and `fee_bps` must sit between 100 and 200.

## Tests

`just test` runs three layers.

- Aiken: mint, add, approve, claim, the fee split, refunds, pause, a script approver, a shared payout, and property tests that the fee conserves the reward and that receipt names change with the nonce. The scaffold gift-card tests still run.
- MeshJS unit tests for the fee math and for applying script parameters.
- Yaci DevKit: the scaffold smoke test, the gift-card pause and redeem flow, and a CampaignVault flow that locks, rejects an unapproved claim, approves, rejects a short fee, claims, rejects a second claim, rejects an early refund, and refunds after the deadline.

## Quickstart

Requirements: `just` >= 1.37, Aiken v1.1.24, Node.js 22, and `yaci-devkit` (`npm install -g @bloxbean/yaci-devkit@0.12`) for the devnet tests.

```bash
just build
just test
cp frontend/.env.example frontend/.env   # optional; public Koios is the default
just frontend                            # http://localhost:5173
```

Connect a CIP-30 wallet on preprod for the Brand and Creator tabs. Browse works with no wallet.

![Brand tab, with the fee breakdown](docs/brand.png)

![Creator tab](docs/creator.png)

### Hosting the frontend

The app is a static Vite build. From a clone of this repository:

```bash
cd frontend
npm install
npm run build
```

The site is `frontend/dist`. `public/protocol.json` is copied into the build, so the preprod script address and fee address travel with it. `VITE_*` variables are read at build time. Leave them unset and a production build calls `https://preprod.koios.rest/api/v1/` directly. Public Koios allows that from the browser. Set `VITE_KOIOS_URL` to use a different Koios base. Set `VITE_BLOCKFROST_PROJECT_ID` and `VITE_PROVIDER=blockfrost` if you prefer Blockfrost. Those values end up in the JavaScript bundle.

On a static host such as Vercel or Render, set the project root to `frontend`, the framework to Vite, and the output directory to `dist`. The build compiles `../off-chain`, which is present when the host clones the whole repository. A `/koios` rewrite is optional. `frontend/vercel.json` and the Vite dev server both proxy `/koios` to Koios, and `vite dev` still uses that proxy. A production build does not need the rewrite.

## Preprod

`just deploy-preprod` reads `secrets/preprod.mnemonic` (gitignored) and uses public Koios when no Blockfrost key is set. The fee is 150 basis points, paid to the operator address. A 250 tADA campaign was locked, a 200 tADA allocation was approved, and the creator claimed it.

| What | Value |
| --- | --- |
| Operator / fee address | [`addr_test1qqs7z2whupymewp2fzc6kj39slrgc9256kz204dtsykykkuxvclfdvj6yguj5qxjjf5jhwdz52uj3gwcjh4reef3pmrqmz8rx9`](https://preprod.cardanoscan.io/address/addr_test1qqs7z2whupymewp2fzc6kj39slrgc9256kz204dtsykykkuxvclfdvj6yguj5qxjjf5jhwdz52uj3gwcjh4reef3pmrqmz8rx9) |
| Settings script hash and policy id | [`1f1b0682a3984cfbad5c5c92d64e0797386d5172de2db1c8cae02008`](https://preprod.cardanoscan.io/tokenPolicy/1f1b0682a3984cfbad5c5c92d64e0797386d5172de2db1c8cae02008) |
| Settings script address | [`addr_test1wq03kp5z5wvye7adt3wf94jwq7tnsm23wt0zmvwgetszqzq66zl3s`](https://preprod.cardanoscan.io/address/addr_test1wq03kp5z5wvye7adt3wf94jwq7tnsm23wt0zmvwgetszqzq66zl3s) |
| Settings token name | `73657474696e6773` (`settings`) |
| Campaign script hash | `fcd2c421ef7dbbbad5fae6ea38a3af14008f7675a9a56cc05cf3e6b2` |
| Campaign script address | [`addr_test1wr7d93ppaa7mhwk4ltnw5w9r4u2qprmkwk562mxqtne7dvs02w5xa`](https://preprod.cardanoscan.io/address/addr_test1wr7d93ppaa7mhwk4ltnw5w9r4u2qprmkwk562mxqtne7dvs02w5xa) |
| Identity policy id | [`c4e947036668d96c46bfb9bd1ea3d1b797fcd5026e04f7337656f280`](https://preprod.cardanoscan.io/tokenPolicy/c4e947036668d96c46bfb9bd1ea3d1b797fcd5026e04f7337656f280) |

The Settings validator is one script, so its hash and its NFT policy id are the same. The identity policy id is the hash of the minting policy. Both scripts are reference scripts on the campaign address, 30 tADA each.

| Transaction | Hash |
| --- | --- |
| Settings launch | [`db34195873e7a552395d951666eae405fdebcfc5d142b7495452fdc712d22eec`](https://preprod.cardanoscan.io/transaction/db34195873e7a552395d951666eae405fdebcfc5d142b7495452fdc712d22eec) |
| Reference scripts | [`62668bc847c51b08ff4db105341d3356be71626145f58925a30434b0ca6b03c0`](https://preprod.cardanoscan.io/transaction/62668bc847c51b08ff4db105341d3356be71626145f58925a30434b0ca6b03c0) |
| Smoke: lock 250 tADA | [`4a4bb5acf9d266e8c57ac85ff7b25b0e1c0d1d0a8037bbeed8f7df72d7fae31b`](https://preprod.cardanoscan.io/transaction/4a4bb5acf9d266e8c57ac85ff7b25b0e1c0d1d0a8037bbeed8f7df72d7fae31b) |
| Smoke: add creator, 200 tADA | [`76fb35cf668da958719d068859be99eb464cf1236984aed11fc40a062ec8bf3d`](https://preprod.cardanoscan.io/transaction/76fb35cf668da958719d068859be99eb464cf1236984aed11fc40a062ec8bf3d) |
| Smoke: approve | [`f8192e3d1a1f351868cc3212ba33a0b27ca2f3a74ca389d77c48eac68a6cf8ac`](https://preprod.cardanoscan.io/transaction/f8192e3d1a1f351868cc3212ba33a0b27ca2f3a74ca389d77c48eac68a6cf8ac) |
| Smoke: claim, 1.5% fee | [`c949a64f260247a852c83152fac1cf1506f7b794f7bb5b55d89efacba5fbcd4d`](https://preprod.cardanoscan.io/transaction/c949a64f260247a852c83152fac1cf1506f7b794f7bb5b55d89efacba5fbcd4d) |

The same record is in [frontend/public/protocol.json](frontend/public/protocol.json).

## Pitch & business model

The pitch is [docs/CampaignVault_Pitch.pdf](docs/CampaignVault_Pitch.pdf). CampaignVault charges a 1.5% protocol fee on each creator claim and no fee on refunds. The fee address is a script parameter, so a brand cannot redirect it.

## Pre-existing and open-source components

The first commit is an unmodified [cardano-init](https://github.com/input-output-hk/cardano-init) scaffold. That includes the gift-card example (`on-chain/validators/giftcard.ak`, the gift-card bindings and tests under `off-chain/`, and `spec/giftcard.md`), the Yaci DevKit smoke test under `devnet/`, and generated config such as the root `.env`.

Open-source libraries used as published:

- [contracts-library](https://github.com/input-output-hk/contracts-library): `contracts-library-aiken` v0.1.0 on chain, and `@contracts-library/meshjs` 0.2.0 off chain. CampaignVault calls `is_authorized` and `protocol_settings`; the Settings validator itself is the library's.
- [MeshJS](https://meshjs.dev/) `@meshsdk/core` 2.0.1, for transaction building in the off-chain package and the frontend.
- Aiken standard library `aiken-lang/stdlib` v4.0.0, and `aiken-lang/fuzz` v3.0.0 for the property tests.
- [Yaci DevKit](https://github.com/bloxbean/yaci-devkit) 0.12, for the local devnet and the integration tests.
- Frontend: [Vite](https://vite.dev/) 6, [React](https://react.dev/) 18, TypeScript, and `@vitejs/plugin-react`. `buffer`, `crypto-browserify`, `stream-browserify`, and `events` let Mesh run in the browser. Off-chain tests use Vitest. Hashing uses `@noble/hashes`.

## New work in this hackathon

- The CampaignVault spend validator and the identity minting policy (`on-chain/validators/campaign.ak` and `on-chain/lib/vault/`).
- Their tests: Aiken unit tests, Aiken property tests, and the Yaci devnet end-to-end test that locks, approves, claims with the fee, and refunds after the deadline.
- The MeshJS off-chain code that builds those transactions (`off-chain/src/campaign.ts` and its unit tests).
- The preprod deploy script (`off-chain/src/deploy-preprod.ts`).
- The frontend (`frontend/`), including browse, brand, and creator flows against preprod.

## Roadmap

- Show native-token rewards in the app. The validator already accepts a non-ADA reward with companion lovelace.
- Several milestones per creator, each with its own approval.
- Approver credentials that are scripts, using the withdraw-0 path already in the validator.
- A dedicated treasury address, then a mainnet deployment of the same scripts.

## Team

[Frederick Koo (@ledumkelvin), Founder & Builder](https://x.com/ledumkelvin). GitHub: [@kookelvin14-crypto](https://github.com/kookelvin14-crypto). Solo entry.
