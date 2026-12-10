//// CampaignVault validation.
////
//// Authorization goes through `contracts_library/authorization`: a key signs
//// the transaction, a script authorizes by being withdrawn (withdraw-0). The
//// protocol pause flag is the contracts-library Settings datum, read from a
//// reference input. Deadlines use the transaction validity range, the same
//// predicate linear vesting uses (`interval.is_entirely_after` /
//// `is_entirely_before`), so a transaction cannot be included on the wrong
//// side of the deadline.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite, is_entirely_after, is_entirely_before}
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{
  AssetName, Assets, PolicyId, ada_asset_name, ada_policy_id, lovelace_of,
  quantity_of, tokens,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/authorization
use protocol_settings
use vault/types.{
  AddCreator, Allocation, Approve, CampaignRedeemer, CampaignState, Claim,
  Creator, Fee, PayoutDatum, PayoutKind, Pool, Refund, RefundAllocation,
  RefundPool, fee_denominator, max_fee_bps, min_fee_bps, min_output_lovelace,
}

/// Fee and creator share of `amount`. The fee rounds down.
pub fn split_fee(amount: Int, fee_bps: Int) -> (Int, Int) {
  let fee = amount * fee_bps / fee_denominator
  (fee, amount - fee)
}

pub fn fee_bps_valid(fee_bps: Int) -> Bool {
  fee_bps >= min_fee_bps && fee_bps <= max_fee_bps
}

/// True when the reward asset is lovelace.
pub fn reward_is_ada(policy: PolicyId, name: AssetName) -> Bool {
  policy == ada_policy_id && name == ada_asset_name
}

/// Campaign NFT asset name: blake2b-256 of the seed output reference.
/// Spending that output can happen once, so the name is unique.
pub fn campaign_nft_name(seed: OutputReference) -> AssetName {
  blake2b_256(
    bytearray.concat(
      seed.transaction_id,
      bytearray.from_int_big_endian(seed.output_index, 8),
    ),
  )
}

/// Receipt asset name bound to one pool NFT, one nonce and one creator.
pub fn receipt_name(
  nft_name: AssetName,
  nonce: Int,
  creator: Credential,
) -> AssetName {
  blake2b_256(
    bytearray.concat(
      bytearray.concat(nft_name, bytearray.from_int_big_endian(nonce, 8)),
      credential_bytes(creator),
    ),
  )
}

fn credential_bytes(credential: Credential) -> ByteArray {
  when credential is {
    VerificationKey(hash) -> hash
    Script(hash) -> hash
  }
}

fn authorized(who: Credential, tx: Transaction) -> Bool {
  authorization.is_authorized(who, tx.extra_signatories, tx.withdrawals)
}

/// Settings reference input says the protocol is not paused.
fn live(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  !protocol_settings.read(tx, settings_policy, settings_token_name).pause_protocol
}

fn reward_of(value: Assets, policy: PolicyId, name: AssetName) -> Int {
  if reward_is_ada(policy, name) {
    lovelace_of(value)
  } else {
    quantity_of(value, policy, name)
  }
}

fn output_at(outputs: List<Output>, index: Int) -> Output {
  expect Some(output) = list.at(outputs, index)
  expect output.reference_script == None
  output
}

fn expect_payout(output: Output, tag: ByteArray, kind: PayoutKind) -> Bool {
  expect InlineDatum(raw) = output.datum
  expect datum: PayoutDatum = raw
  datum.tag == tag && datum.kind == kind
}

fn only_this_token(value: Assets, policy: PolicyId, name: AssetName) -> Bool {
  expect [Pair(got, qty)] = tokens(value, policy) |> dict.to_pairs()
  got == name && qty == 1
}

fn no_policy_tokens(value: Assets, policy: PolicyId) -> Bool {
  dict.is_empty(tokens(value, policy))
}

fn at_script(input: Input, script: ByteArray) -> Bool {
  input.output.address.payment_credential == Script(script)
}

/// Spend entry. Mismatched state/redeemer pairs are rejected.
pub fn validate_spend(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  fee_address: Address,
  fee_bps: Int,
  state: CampaignState,
  action: CampaignRedeemer,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect live(tx, settings_policy, settings_token_name)
  expect Some(own_input) = list.find(
    tx.inputs,
    fn(input) { input.output_reference == own_ref },
  )
  let own = own_input.output
  when (state, action) is {
    (Pool { .. }, AddCreator { .. }) ->
      validate_add(fee_bps, state, action, own, tx)
    (Allocation { .. }, Approve { .. }) ->
      validate_approve(state, action, own, tx)
    (Allocation { .. }, Claim { .. }) ->
      validate_claim(fee_address, fee_bps, state, action, own, tx)
    (Pool { .. }, RefundPool { .. }) ->
      validate_refund_pool(state, action, own, tx)
    (Allocation { .. }, RefundAllocation { .. }) ->
      validate_refund_allocation(state, action, own, tx)
    _ -> False
  }
}

fn validate_add(
  fee_bps: Int,
  state: CampaignState,
  action: CampaignRedeemer,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect  
      Pool {
        brand,
        approver,
        deadline,
        identity_policy,
        nft_name,
        reward_policy,
        reward_name,
        next_nonce,
      }
    = state
  expect  
      AddCreator {
        creator,
        amount,
        companion_lovelace,
        continuation_index,
        allocation_index,
      }
    = action
  expect authorized(brand, tx)
  expect is_entirely_before(tx.validity_range, deadline)
  expect fee_bps_valid(fee_bps)
  expect continuation_index != allocation_index
  expect next_nonce >= 0
  expect reward_policy != identity_policy
  expect only_this_token(own.value, identity_policy, nft_name)

  let ada = reward_is_ada(reward_policy, reward_name)
  expect amount > 0
  let (fee, net) = split_fee(amount, fee_bps)
  expect fee > 0 && net > 0
  if ada {
    expect companion_lovelace == 0
    expect fee >= min_output_lovelace && net >= min_output_lovelace
  } else {
    expect companion_lovelace >= min_output_lovelace
  }

  let receipt = receipt_name(nft_name, next_nonce, creator)
  expect [Pair(minted_name, minted_qty)] = tokens(tx.mint, identity_policy)
    |> dict.to_pairs()
  expect minted_name == receipt && minted_qty == 1

  let continuation = output_at(tx.outputs, continuation_index)
  let allocation = output_at(tx.outputs, allocation_index)
  expect continuation.address == own.address
  expect allocation.address == own.address

  expect InlineDatum(cont_raw) = continuation.datum
  expect cont_state: CampaignState = cont_raw
  expect
    cont_state == Pool {
      brand,
      approver,
      deadline,
      identity_policy,
      nft_name,
      reward_policy,
      reward_name,
      next_nonce: next_nonce + 1,
    }

  expect InlineDatum(alloc_raw) = allocation.datum
  expect alloc_state: CampaignState = alloc_raw
  expect
    alloc_state == Allocation {
      brand,
      approver,
      creator,
      deadline,
      identity_policy,
      nft_name,
      receipt_name: receipt,
      reward_policy,
      reward_name,
      amount,
      approved: False,
    }

  expect only_this_token(continuation.value, identity_policy, nft_name)
  expect only_this_token(allocation.value, identity_policy, receipt)
  expect
    reward_of(own.value, reward_policy, reward_name) == reward_of(
      continuation.value,
      reward_policy,
      reward_name,
    ) + amount
  expect reward_of(allocation.value, reward_policy, reward_name) == amount

  if ada {
    lovelace_of(continuation.value) == lovelace_of(own.value) - amount && lovelace_of(
      allocation.value,
    ) == amount
  } else {
    lovelace_of(continuation.value) == lovelace_of(own.value) - companion_lovelace && lovelace_of(
      allocation.value,
    ) == companion_lovelace && quantity_of(
      continuation.value,
      reward_policy,
      reward_name,
    ) == quantity_of(own.value, reward_policy, reward_name) - amount && quantity_of(
      allocation.value,
      reward_policy,
      reward_name,
    ) == amount
  }
}

fn validate_approve(
  state: CampaignState,
  action: CampaignRedeemer,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect  
      Allocation {
        brand,
        approver,
        creator,
        deadline,
        identity_policy,
        nft_name,
        receipt_name,
        reward_policy,
        reward_name,
        amount,
        approved,
      }
    = state
  expect Approve { continuation_index } = action
  expect !approved
  expect authorized(approver, tx)
  expect is_entirely_before(tx.validity_range, deadline)
  expect no_policy_tokens(tx.mint, identity_policy)
  let continuation = output_at(tx.outputs, continuation_index)
  expect continuation.address == own.address
  expect continuation.value == own.value
  expect InlineDatum(raw) = continuation.datum
  expect next: CampaignState = raw
  next == Allocation {
    brand,
    approver,
    creator,
    deadline,
    identity_policy,
    nft_name,
    receipt_name,
    reward_policy,
    reward_name,
    amount,
    approved: True,
  }
}

fn validate_claim(
  fee_address: Address,
  fee_bps: Int,
  state: CampaignState,
  action: CampaignRedeemer,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect  
      Allocation {
        creator,
        deadline,
        identity_policy,
        receipt_name,
        reward_policy,
        reward_name,
        amount,
        approved,
        ..
      }
    = state
  expect Claim { creator_output, fee_output } = action
  expect approved
  expect authorized(creator, tx)
  expect is_entirely_before(tx.validity_range, deadline)
  expect fee_bps_valid(fee_bps)
  expect no_policy_tokens(tx.mint, identity_policy)
  expect creator_output != fee_output
  let (fee, net) = split_fee(amount, fee_bps)
  expect fee > 0 && net > 0 && fee + net == amount
  expect reward_of(own.value, reward_policy, reward_name) == amount

  let creator_out = output_at(tx.outputs, creator_output)
  let fee_out = output_at(tx.outputs, fee_output)
  expect expect_payout(creator_out, receipt_name, Creator)
  expect expect_payout(fee_out, receipt_name, Fee)
  expect creator_out.address.payment_credential == creator
  expect fee_out.address == fee_address
  expect only_this_token(creator_out.value, identity_policy, receipt_name)
  expect no_policy_tokens(fee_out.value, identity_policy)
  expect only_this_token(own.value, identity_policy, receipt_name)
  expect reward_of(creator_out.value, reward_policy, reward_name) == net
  expect reward_of(fee_out.value, reward_policy, reward_name) == fee

  if reward_is_ada(reward_policy, reward_name) {
    expect fee >= min_output_lovelace && net >= min_output_lovelace
    lovelace_of(own.value) == amount && lovelace_of(creator_out.value) == net && lovelace_of(
      fee_out.value,
    ) == fee
  } else {
    lovelace_of(creator_out.value) == lovelace_of(own.value) && lovelace_of(
      own.value,
    ) >= min_output_lovelace && lovelace_of(fee_out.value) >= min_output_lovelace
  }
}

fn validate_refund_pool(
  state: CampaignState,
  action: CampaignRedeemer,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect  
      Pool {
        brand,
        deadline,
        identity_policy,
        nft_name,
        reward_policy,
        reward_name,
        ..
      }
    = state
  expect RefundPool { brand_output } = action
  expect authorized(brand, tx)
  expect is_entirely_after(tx.validity_range, deadline)
  expect [Pair(burned, qty)] = tokens(tx.mint, identity_policy)
    |> dict.to_pairs()
  expect burned == nft_name && qty == -1
  expect only_this_token(own.value, identity_policy, nft_name)
  let paid = output_at(tx.outputs, brand_output)
  expect expect_payout(paid, nft_name, Refund)
  expect paid.address.payment_credential == brand
  expect no_policy_tokens(paid.value, identity_policy)
  if reward_is_ada(reward_policy, reward_name) {
    lovelace_of(paid.value) == lovelace_of(own.value)
  } else {
    quantity_of(paid.value, reward_policy, reward_name) == quantity_of(
      own.value,
      reward_policy,
      reward_name,
    ) && lovelace_of(paid.value) == lovelace_of(own.value)
  }
}

fn validate_refund_allocation(
  state: CampaignState,
  action: CampaignRedeemer,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect  
      Allocation {
        brand,
        deadline,
        identity_policy,
        receipt_name,
        reward_policy,
        reward_name,
        amount,
        ..
      }
    = state
  expect RefundAllocation { brand_output } = action
  expect authorized(brand, tx)
  expect is_entirely_after(tx.validity_range, deadline)
  expect [Pair(burned, qty)] = tokens(tx.mint, identity_policy)
    |> dict.to_pairs()
  expect burned == receipt_name && qty == -1
  expect only_this_token(own.value, identity_policy, receipt_name)
  expect reward_of(own.value, reward_policy, reward_name) == amount
  let paid = output_at(tx.outputs, brand_output)
  expect expect_payout(paid, receipt_name, Refund)
  expect paid.address.payment_credential == brand
  expect no_policy_tokens(paid.value, identity_policy)
  if reward_is_ada(reward_policy, reward_name) {
    lovelace_of(paid.value) == amount && lovelace_of(own.value) == amount
  } else {
    quantity_of(paid.value, reward_policy, reward_name) == amount && lovelace_of(
      paid.value,
    ) == lovelace_of(own.value)
  }
}

fn script_inputs(tx: Transaction, script: ByteArray) -> List<Input> {
  list.filter(tx.inputs, fn(input) { at_script(input, script) })
}

/// Create a campaign: spend the seed, mint one NFT, lock a well-formed pool.
pub fn validate_mint_campaign(
  campaign_script: ByteArray,
  seed: OutputReference,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
  let nft = campaign_nft_name(seed)
  expect [Pair(name, qty)] = tokens(tx.mint, policy_id) |> dict.to_pairs()
  expect name == nft && qty == 1
  expect Some(locked) = list.find(
    tx.outputs,
    fn(output) {
      output.address.payment_credential == Script(campaign_script) && quantity_of(
        output.value,
        policy_id,
        nft,
      ) == 1
    },
  )
  expect locked.reference_script == None
  expect InlineDatum(raw) = locked.datum
  expect  
      Pool {
        brand,
        deadline,
        identity_policy,
        nft_name,
        reward_policy,
        reward_name,
        next_nonce,
        ..
      }
    = raw
  expect authorized(brand, tx)
  expect identity_policy == policy_id
  expect nft_name == nft
  expect next_nonce == 0
  expect reward_policy != identity_policy
  expect deadline > 0
  expect Finite(now) = tx.validity_range.lower_bound.bound_type
  expect now < deadline
  let opening = reward_of(locked.value, reward_policy, reward_name)
  if reward_is_ada(reward_policy, reward_name) {
    opening >= min_output_lovelace
  } else {
    opening > 0 && lovelace_of(locked.value) >= min_output_lovelace
  }
}

/// Mint one receipt while a pool UTxO of this policy sits at the campaign script
/// and a new allocation output holds the receipt under the derived name.
pub fn validate_mint_receipt(
  campaign_script: ByteArray,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  expect [Pair(name, qty)] = tokens(tx.mint, policy_id) |> dict.to_pairs()
  expect qty == 1
  expect Some(pool_input) = list.find(
    script_inputs(tx, campaign_script),
    fn(input) { holds_single_policy_token(input.output, policy_id) },
  )
  expect InlineDatum(pool_raw) = pool_input.output.datum
  expect Pool { identity_policy, nft_name, next_nonce, .. } = pool_raw
  expect identity_policy == policy_id
  expect Some(allocation) = list.find(
    tx.outputs,
    fn(output) {
      output.address.payment_credential == Script(campaign_script) && quantity_of(
        output.value,
        policy_id,
        name,
      ) == 1
    },
  )
  expect InlineDatum(alloc_raw) = allocation.datum
  expect Allocation { creator: who, receipt_name: expected, approved, .. } = alloc_raw
  expect !approved
  name == expected && name == receipt_name(nft_name, next_nonce, who)
}

fn holds_single_policy_token(output: Output, policy: PolicyId) -> Bool {
  list.length(dict.to_pairs(tokens(output.value, policy))) == 1
}

/// Burn a single identity-policy token that an input at the campaign script holds.
pub fn validate_burn(
  campaign_script: ByteArray,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  expect [Pair(name, qty)] = tokens(tx.mint, policy_id) |> dict.to_pairs()
  expect qty == -1
  list.any(
    script_inputs(tx, campaign_script),
    fn(input) { quantity_of(input.output.value, policy_id, name) >= 1 },
  )
}
