use aiken/fuzz
use cardano/address.{VerificationKey}
use vault/logic.{fee_bps_valid, receipt_name, split_fee}
use vault/types.{max_fee_bps, min_fee_bps}

const nft = #"1111111111111111111111111111111111111111111111111111111111111111"

const creator_hash = #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"

test prop_split_conserves_the_reward(
  (amount, bps) via fuzz.tuple(
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(min_fee_bps, max_fee_bps),
  ),
) {
  let (fee, net) = split_fee(amount, bps)
  and {
    fee + net == amount,
    fee >= 0,
    net >= 0,
    fee == amount * bps / 10_000,
    fee * 10_000 <= amount * bps,
  }
}

test prop_fee_band(bps via fuzz.int_between(0, 10_000)) {
  fee_bps_valid(bps) == ( bps >= min_fee_bps && bps <= max_fee_bps )
}

test prop_receipt_name_depends_on_nonce(
  (nonce, other) via fuzz.tuple(
    fuzz.int_between(0, 5_000),
    fuzz.int_between(0, 5_000),
  ),
) {
  let creator = VerificationKey(creator_hash)
  if nonce == other {
    receipt_name(nft, nonce, creator) == receipt_name(nft, other, creator)
  } else {
    receipt_name(nft, nonce, creator) != receipt_name(nft, other, creator)
  }
}
