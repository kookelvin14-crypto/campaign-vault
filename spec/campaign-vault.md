# CampaignVault

CampaignVault is an escrow for creator campaigns. A brand locks a reward, names an approver and a deadline, and later assigns part of that reward to a creator. The approver releases the milestone. The creator claims what they are owed, and a protocol fee of 1–2% is paid to a fixed fee address. After the deadline, whatever is still locked goes back to the brand.

## Actors

- **Brand.** Locks the pool, adds creators, and refunds after the deadline. Authorizes by a verification key or by a script (withdraw-0).
- **Approver.** May be the brand or someone else. Flips an allocation from unapproved to approved. Same credential style as the brand.
- **Creator.** Claims an approved allocation before the deadline. Receives a receipt token as proof of payment.
- **Protocol.** The fee address and fee rate are parameters of the campaign script, not fields the brand can rewrite.

## Assets

- **Campaign NFT.** Minted once from a seed UTxO. Its name is the blake2b-256 of that output reference. It stays in the pool until the pool is refunded, then it is burned.
- **Receipt.** One token per creator allocation. The name is the blake2b-256 of the campaign NFT name, a nonce, and the creator credential. It sits on the allocation until a claim moves it to the creator, or a refund burns it.
- **Reward.** Lovelace in this version of the transaction builders. The validator also accepts a native asset, with companion lovelace moved alongside it so the allocation UTxO can exist.

## Validators

Both scripts are in `on-chain/validators/campaign.ak`.

`campaign` is the spending validator for the pool and for every allocation. It is parameterized by the Settings NFT, the fee address, and the fee in basis points. Every spend reads the Settings datum from a reference input and fails while `pause_protocol` is true.

`identity` is the minting policy for the NFT and the receipts. It is parameterized by the campaign script hash, so receipts can only be minted or burned while that script is spending an input that holds the token.

## Transactions

1. **Lock.** Spend a seed UTxO, mint the campaign NFT, and lock the reward with a pool datum. The validity lower bound must be before the deadline.
2. **Add creator.** The brand signs. One receipt is minted. The pool continues with the nonce increased and the reward reduced. A new allocation output holds the receipt and the creator's amount, `approved = false`.
3. **Approve.** The approver signs. The allocation continues with the same value and `approved = true`. Nothing is minted.
4. **Claim.** The creator signs, and only if the allocation is approved. The validity range must lie entirely before the deadline. The creator output receives `amount - fee` plus the receipt. The fee output is paid to the parameter fee address and carries exactly the fee. Both outputs are tagged with the receipt name, so two claims cannot share one output.
5. **Refund.** The brand signs. The validity range must lie entirely after the deadline. A pool refund burns the NFT and pays the remaining lovelace to the brand. An allocation refund burns the receipt and pays the full amount, with no fee.

## Invariants

- The fee is `amount * fee_bps / 10_000`, rounded down, with `fee_bps` between 100 and 200. The fee and the creator's share are both checked exactly.
- For a lovelace reward, each of those shares must be at least 2 ADA so the output can carry its datum.
- Datums on continuing outputs are reproduced field by field. Only the nonce (on add) or the approved flag (on approve) changes.
- A receipt cannot be minted unless a pool input of this policy is spent and the new allocation names that receipt.
- A receipt held by a creator cannot be burned: burning requires the token to sit on a campaign-script input.
- Missing Settings, a paused protocol, a missing signature, a wrong fee, an early refund, and a claim before approval all fail.

## contracts-library

`contracts_library/authorization.is_authorized` decides every brand, approver, and creator check. A key must be in `extra_signatories`. A script must appear as a withdrawal, which is the withdraw-0 pattern.

`protocol_settings.read` loads the contracts-library Settings datum (`get_settings_datum`) and the campaign refuses to move while `pause_protocol` is true. The same Settings instance can pause the scaffold gift card and CampaignVault.

Deadlines use `interval.is_entirely_before` and `interval.is_entirely_after`, so the whole validity range has to sit on the correct side of the deadline. That is the same time rule linear vesting uses for recovery.
