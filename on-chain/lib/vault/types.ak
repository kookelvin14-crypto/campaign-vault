//// CampaignVault state and actions.
////
//// A brand locks a reward at the campaign script together with a one-shot
//// identity NFT. Each creator allocation is another UTxO at the same script,
//// holding its reward and a unique receipt token. The approver flips
//// `approved` on; the creator then claims, paying the protocol fee. After the
//// deadline the brand refunds whatever is still locked.

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// 1% in basis points. Claims and new allocations reject a fee outside
/// [min_fee_bps, max_fee_bps].
pub const min_fee_bps = 100

/// 2% in basis points.
pub const max_fee_bps = 200

pub const fee_denominator = 10_000

/// Lovelace an output that carries a datum (and, on claim, a receipt token)
/// must hold so the ledger can accept it. Also the minimum companion ADA moved
/// with a native-token allocation.
pub const min_output_lovelace = 2_000_000

/// The live reward pool for one campaign.
pub type CampaignState {
  Pool {
    brand: Credential,
    approver: Credential,
    /// POSIX milliseconds. Claims and approvals must be entirely before this
    /// instant; refunds must be entirely after it.
    deadline: Int,
    identity_policy: PolicyId,
    nft_name: AssetName,
    reward_policy: PolicyId,
    reward_name: AssetName,
    /// Mixed into the next receipt name. Increases by one on each add.
    next_nonce: Int,
  }
  Allocation {
    brand: Credential,
    approver: Credential,
    creator: Credential,
    deadline: Int,
    identity_policy: PolicyId,
    nft_name: AssetName,
    receipt_name: AssetName,
    reward_policy: PolicyId,
    reward_name: AssetName,
    amount: Int,
    approved: Bool,
  }
}

/// How a campaign UTxO may be spent. Output indexes are into the transaction
/// outputs, so each required payment is a specific output (anti double satisfaction).
pub type CampaignRedeemer {
  AddCreator {
    creator: Credential,
    amount: Int,
    /// Lovelace moved onto a native-token allocation. Must be 0 when the
    /// reward itself is lovelace.
    companion_lovelace: Int,
    continuation_index: Int,
    allocation_index: Int,
  }
  Approve { continuation_index: Int }
  Claim { creator_output: Int, fee_output: Int }
  RefundPool { brand_output: Int }
  RefundAllocation { brand_output: Int }
}

/// Mint and burn of identity NFTs and per-creator receipt tokens.
pub type IdentityRedeemer {
  MintCampaign { seed: OutputReference }
  MintReceipt
  BurnReceipt
  BurnCampaign
}

/// Tags the output a spend is paying, bound to one receipt (or the pool NFT).
pub type PayoutKind {
  Creator
  Fee
  Refund
}

pub type PayoutDatum {
  tag: ByteArray,
  kind: PayoutKind,
}
