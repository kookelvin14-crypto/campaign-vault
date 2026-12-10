use aiken/interval.{Interval, between, entirely_after, entirely_before}
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
  from_verification_key,
}
use cardano/assets.{
  AssetName, Assets, PolicyId, ada_asset_name, ada_policy_id, add, from_asset,
  from_lovelace, zero,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_output_reference, test_settings_policy, test_settings_token_name,
  with_settings,
}
use vault/logic
use vault/types.{
  AddCreator, Allocation, Approve, BurnCampaign, BurnReceipt, CampaignRedeemer,
  CampaignState, Claim, Creator, Fee, IdentityRedeemer, MintCampaign,
  MintReceipt, PayoutDatum, PayoutKind, Pool, Refund, RefundAllocation,
  RefundPool,
}

// Campaign script: pool and allocation UTxOs. Parameters bind it to one
// Settings instance and to the protocol fee (address + basis points).
validator campaign(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  fee_address: Address,
  fee_bps: Int,
) {
  spend(
    datum: Option<CampaignState>,
    redeemer: CampaignRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(state) = datum
    logic.validate_spend(
      settings_policy,
      settings_token_name,
      fee_address,
      fee_bps,
      state,
      redeemer,
      own_ref,
      tx,
    )
  }

  else(_) {
    fail
  }
}

// Identity minting policy, parameterized by the campaign script hash.
validator identity(campaign_script: ByteArray) {
  mint(redeemer: IdentityRedeemer, policy_id: PolicyId, tx: Transaction) {
    when redeemer is {
      MintCampaign { seed } ->
        logic.validate_mint_campaign(campaign_script, seed, policy_id, tx)
      MintReceipt -> logic.validate_mint_receipt(campaign_script, policy_id, tx)
      BurnReceipt -> logic.validate_burn(campaign_script, policy_id, tx)
      BurnCampaign -> logic.validate_burn(campaign_script, policy_id, tx)
    }
  }

  else(_) {
    fail
  }
}

// --- tests -------------------------------------------------------------------

const brand_hash = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const approver_hash =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const creator_hash = #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"

const fee_hash = #"f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6"

const script_hash = #"d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"

const policy_id = #"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"

const nft_name =
  #"1111111111111111111111111111111111111111111111111111111111111111"

const other_receipt =
  #"2222222222222222222222222222222222222222222222222222222222222222"

const deadline = 1_700_000_000_000

const fee_bps = 150

const pool_lovelace = 400_000_000

const allocation_amount = 200_000_000

// 200_000_000 * 150 / 10_000
const fee_lovelace = 3_000_000

const net_lovelace = 197_000_000

const brand: Credential = VerificationKey(brand_hash)

const approver: Credential = VerificationKey(approver_hash)

const creator: Credential = VerificationKey(creator_hash)

fn fee_address() -> Address {
  from_verification_key(fee_hash)
}

fn script_address() -> Address {
  from_script(script_hash)
}

fn key_address(hash: ByteArray) -> Address {
  from_verification_key(hash)
}

fn own_ref() -> OutputReference {
  mock_output_reference(1)
}

fn seed_ref() -> OutputReference {
  mock_output_reference(7)
}

fn ada_nft(lovelace: Int, name: AssetName) -> Assets {
  from_lovelace(lovelace) |> add(policy_id, name, 1)
}

fn out(addr: Address, value: Assets, state: CampaignState) -> Output {
  Output {
    address: addr,
    value,
    datum: InlineDatum(state),
    reference_script: None,
  }
}

fn pay(addr: Address, value: Assets, datum: PayoutDatum) -> Output {
  Output {
    address: addr,
    value,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn inp(index: Int, output: Output) -> Input {
  Input { output_reference: mock_output_reference(index), output }
}

fn pool_state(nonce: Int) -> CampaignState {
  Pool {
    brand,
    approver,
    deadline,
    identity_policy: policy_id,
    nft_name,
    reward_policy: ada_policy_id,
    reward_name: ada_asset_name,
    next_nonce: nonce,
  }
}

fn receipt() -> ByteArray {
  logic.receipt_name(nft_name, 0, creator)
}

fn allocation_state(approved: Bool) -> CampaignState {
  Allocation {
    brand,
    approver,
    creator,
    deadline,
    identity_policy: policy_id,
    nft_name,
    receipt_name: receipt(),
    reward_policy: ada_policy_id,
    reward_name: ada_asset_name,
    amount: allocation_amount,
    approved,
  }
}

fn payout(tag: ByteArray, kind: PayoutKind) -> PayoutDatum {
  PayoutDatum { tag, kind }
}

fn spend(
  datum: CampaignState,
  redeemer: CampaignRedeemer,
  tx: Transaction,
) -> Bool {
  campaign.spend(
    test_settings_policy,
    test_settings_token_name,
    fee_address(),
    fee_bps,
    Some(datum),
    redeemer,
    own_ref(),
    tx,
  )
}

fn base(
  inputs: List<Input>,
  outputs: List<Output>,
  mint: Assets,
  range: Interval,
  signers: List<ByteArray>,
  paused: Bool,
) -> Transaction {
  let tx = Transaction {
    ..placeholder,
    inputs,
    outputs,
    mint,
    validity_range: range,
    extra_signatories: signers,
  }
  with_settings(tx, paused)
}

fn before_deadline() -> Interval {
  entirely_before(deadline)
}

fn after_deadline() -> Interval {
  entirely_after(deadline)
}

test success_mint_campaign() {
  let seed = seed_ref()
  let nft = logic.campaign_nft_name(seed)
  let locked = out(
    script_address(),
    ada_nft(pool_lovelace, nft),
    pool_state_named(nft),
  )
  let tx = base(
    [
      inp(
        7,
        out(key_address(brand_hash), from_lovelace(2_000_000), pool_state(0)),
      ),
    ],
    [locked],
    from_asset(policy_id, nft, 1),
    between(1_000, deadline - 1),
    [brand_hash],
    False,
  )
  identity.mint(script_hash, MintCampaign { seed }, policy_id, tx)
}

fn pool_state_named(name: AssetName) -> CampaignState {
  Pool {
    brand,
    approver,
    deadline,
    identity_policy: policy_id,
    nft_name: name,
    reward_policy: ada_policy_id,
    reward_name: ada_asset_name,
    next_nonce: 0,
  }
}

test fail_mint_without_seed() fail {
  let seed = seed_ref()
  let nft = logic.campaign_nft_name(seed)
  let tx = base(
    [
      inp(
        3,
        out(key_address(brand_hash), from_lovelace(2_000_000), pool_state(0)),
      ),
    ],
    [out(script_address(), ada_nft(pool_lovelace, nft), pool_state_named(nft))],
    from_asset(policy_id, nft, 1),
    between(1_000, deadline - 1),
    [brand_hash],
    False,
  )
  identity.mint(script_hash, MintCampaign { seed }, policy_id, tx)
}

fn add_tx(continuation_lovelace: Int, allocation_lovelace: Int) -> Transaction {
  let name = receipt()
  let continuation = out(
    script_address(),
    ada_nft(continuation_lovelace, nft_name),
    pool_state(1),
  )
  let allocation = out(
    script_address(),
    ada_nft(allocation_lovelace, name),
    allocation_state(False),
  )
  base(
    [
      inp(
        1,
        out(script_address(), ada_nft(pool_lovelace, nft_name), pool_state(0)),
      ),
    ],
    [continuation, allocation],
    from_asset(policy_id, name, 1),
    before_deadline(),
    [brand_hash],
    False,
  )
}

test success_add_creator() {
  spend(
    pool_state(0),
    AddCreator {
      creator,
      amount: allocation_amount,
      companion_lovelace: 0,
      continuation_index: 0,
      allocation_index: 1,
    },
    add_tx(pool_lovelace - allocation_amount, allocation_amount),
  )
}

test fail_add_does_not_conserve_value() fail {
  spend(
    pool_state(0),
    AddCreator {
      creator,
      amount: allocation_amount,
      companion_lovelace: 0,
      continuation_index: 0,
      allocation_index: 1,
    },
    // Pool keeps the full balance and the allocation is funded from nowhere
    // the script can see: the continuation was not reduced.
    add_tx(pool_lovelace, allocation_amount),
  )
}

test fail_add_while_paused() fail {
  let tx = add_tx(pool_lovelace - allocation_amount, allocation_amount)
  spend(
    pool_state(0),
    AddCreator {
      creator,
      amount: allocation_amount,
      companion_lovelace: 0,
      continuation_index: 0,
      allocation_index: 1,
    },
    with_settings(tx, True),
  )
}

fn approve_tx() -> Transaction {
  let continuation = out(
    script_address(),
    ada_nft(allocation_amount, receipt()),
    allocation_state(True),
  )
  base(
    [
      inp(
        1,
        out(
          script_address(),
          ada_nft(allocation_amount, receipt()),
          allocation_state(False),
        ),
      ),
    ],
    [continuation],
    zero,
    before_deadline(),
    [approver_hash],
    False,
  )
}

test success_approve() {
  spend(
    allocation_state(False),
    Approve { continuation_index: 0 },
    approve_tx(),
  )
}

test success_approve_by_script() {
  let script_approver = Script(approver_hash)
  let state = Allocation {
    brand,
    approver: script_approver,
    creator,
    deadline,
    identity_policy: policy_id,
    nft_name,
    receipt_name: logic.receipt_name(nft_name, 0, creator),
    reward_policy: ada_policy_id,
    reward_name: ada_asset_name,
    amount: allocation_amount,
    approved: False,
  }
  let next = Allocation {
    brand,
    approver: script_approver,
    creator,
    deadline,
    identity_policy: policy_id,
    nft_name,
    receipt_name: logic.receipt_name(nft_name, 0, creator),
    reward_policy: ada_policy_id,
    reward_name: ada_asset_name,
    amount: allocation_amount,
    approved: True,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      inp(
        1,
        out(script_address(), ada_nft(allocation_amount, receipt()), state),
      ),
    ],
    outputs: [
      out(script_address(), ada_nft(allocation_amount, receipt()), next),
    ],
    mint: zero,
    validity_range: before_deadline(),
    extra_signatories: [],
    withdrawals: [Pair(script_approver, 0)],
  }
    |> with_settings(False)
  spend(state, Approve { continuation_index: 0 }, tx)
}

fn claim_tx(
  paid_fee: Int,
  signers: List<ByteArray>,
  range: Interval,
) -> Transaction {
  let name = receipt()
  let creator_out = pay(
    key_address(creator_hash),
    ada_nft(net_lovelace, name),
    payout(name, Creator),
  )
  let fee_out = pay(fee_address(), from_lovelace(paid_fee), payout(name, Fee))
  base(
    [
      inp(
        1,
        out(
          script_address(),
          ada_nft(allocation_amount, name),
          allocation_state(True),
        ),
      ),
    ],
    [creator_out, fee_out],
    zero,
    range,
    signers,
    False,
  )
}

test success_claim_pays_protocol_fee() {
  spend(
    allocation_state(True),
    Claim { creator_output: 0, fee_output: 1 },
    claim_tx(fee_lovelace, [creator_hash], before_deadline()),
  )
}

test fail_claim_without_approval() fail {
  let name = receipt()
  let tx = base(
    [
      inp(
        1,
        out(
          script_address(),
          ada_nft(allocation_amount, name),
          allocation_state(False),
        ),
      ),
    ],
    [
      pay(
        key_address(creator_hash),
        ada_nft(net_lovelace, name),
        payout(name, Creator),
      ),
      pay(fee_address(), from_lovelace(fee_lovelace), payout(name, Fee)),
    ],
    zero,
    before_deadline(),
    [creator_hash],
    False,
  )
  spend(allocation_state(False), Claim { creator_output: 0, fee_output: 1 }, tx)
}

test fail_claim_wrong_fee() fail {
  spend(
    allocation_state(True),
    Claim { creator_output: 0, fee_output: 1 },
    claim_tx(fee_lovelace - 1, [creator_hash], before_deadline()),
  )
}

test fail_claim_without_creator_signature() fail {
  spend(
    allocation_state(True),
    Claim { creator_output: 0, fee_output: 1 },
    claim_tx(fee_lovelace, [brand_hash], before_deadline()),
  )
}

test fail_claim_after_deadline() fail {
  spend(
    allocation_state(True),
    Claim { creator_output: 0, fee_output: 1 },
    claim_tx(fee_lovelace, [creator_hash], after_deadline()),
  )
}

test fail_claim_when_paused() fail {
  let tx = claim_tx(fee_lovelace, [creator_hash], before_deadline())
    |> with_settings(True)
  spend(allocation_state(True), Claim { creator_output: 0, fee_output: 1 }, tx)
}

/// Two allocations must not be satisfied by one payout. The second claim
/// points at the first creator's output, which is tagged with a different receipt.
test fail_double_claim_shares_payout() fail {
  let first = receipt()
  let second_creator = VerificationKey(fee_hash)
  let second = logic.receipt_name(nft_name, 1, second_creator)
  let shared = pay(
    key_address(creator_hash),
    ada_nft(net_lovelace, first),
    payout(first, Creator),
  )
  let fee_out = pay(
    fee_address(),
    from_lovelace(fee_lovelace),
    payout(first, Fee),
  )
  let second_state = Allocation {
    brand,
    approver,
    creator: second_creator,
    deadline,
    identity_policy: policy_id,
    nft_name,
    receipt_name: second,
    reward_policy: ada_policy_id,
    reward_name: ada_asset_name,
    amount: allocation_amount,
    approved: True,
  }
  let tx = base(
    [
      inp(
        1,
        out(
          script_address(),
          ada_nft(allocation_amount, first),
          allocation_state(True),
        ),
      ),
      inp(
        4,
        out(script_address(), ada_nft(allocation_amount, second), second_state),
      ),
    ],
    [shared, fee_out],
    zero,
    before_deadline(),
    [creator_hash, fee_hash],
    False,
  )
  // Own input is index 1 in mock_output_reference(1), the first allocation.
  // Spending the second allocation (ref 4) against the same outputs must fail.
  campaign.spend(
    test_settings_policy,
    test_settings_token_name,
    fee_address(),
    fee_bps,
    Some(second_state),
    Claim { creator_output: 0, fee_output: 1 },
    mock_output_reference(4),
    tx,
  )
}

fn refund_pool_tx(range: Interval) -> Transaction {
  let paid = pay(
    key_address(brand_hash),
    from_lovelace(pool_lovelace),
    payout(nft_name, Refund),
  )
  base(
    [
      inp(
        1,
        out(script_address(), ada_nft(pool_lovelace, nft_name), pool_state(0)),
      ),
    ],
    [paid],
    from_asset(policy_id, nft_name, -1),
    range,
    [brand_hash],
    False,
  )
}

test success_refund_pool_after_deadline() {
  spend(
    pool_state(0),
    RefundPool { brand_output: 0 },
    refund_pool_tx(after_deadline()),
  )
}

test fail_early_pool_refund() fail {
  spend(
    pool_state(0),
    RefundPool { brand_output: 0 },
    refund_pool_tx(before_deadline()),
  )
}

fn refund_allocation_tx(range: Interval) -> Transaction {
  let name = receipt()
  let paid = pay(
    key_address(brand_hash),
    from_lovelace(allocation_amount),
    payout(name, Refund),
  )
  base(
    [
      inp(
        1,
        out(
          script_address(),
          ada_nft(allocation_amount, name),
          allocation_state(False),
        ),
      ),
    ],
    [paid],
    from_asset(policy_id, name, -1),
    range,
    [brand_hash],
    False,
  )
}

test success_refund_allocation_after_deadline() {
  spend(
    allocation_state(False),
    RefundAllocation { brand_output: 0 },
    refund_allocation_tx(after_deadline()),
  )
}

test fail_early_allocation_refund() fail {
  spend(
    allocation_state(False),
    RefundAllocation { brand_output: 0 },
    refund_allocation_tx(before_deadline()),
  )
}

test success_mint_receipt_matches_nonce() {
  let name = receipt()
  let pool_in = inp(
    2,
    out(script_address(), ada_nft(pool_lovelace, nft_name), pool_state(0)),
  )
  let allocation = out(
    script_address(),
    ada_nft(allocation_amount, name),
    allocation_state(False),
  )
  let tx = base(
    [pool_in],
    [allocation],
    from_asset(policy_id, name, 1),
    before_deadline(),
    [brand_hash],
    False,
  )
  identity.mint(script_hash, MintReceipt, policy_id, tx)
}

test fail_mint_receipt_wrong_name() fail {
  let tx = base(
    [
      inp(
        2,
        out(script_address(), ada_nft(pool_lovelace, nft_name), pool_state(0)),
      ),
    ],
    [
      out(
        script_address(),
        ada_nft(allocation_amount, other_receipt),
        allocation_state(False),
      ),
    ],
    from_asset(policy_id, other_receipt, 1),
    before_deadline(),
    [brand_hash],
    False,
  )
  identity.mint(script_hash, MintReceipt, policy_id, tx)
}
