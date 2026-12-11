//// Drip stream: reusable validation logic. `validators/stream.ak` is a thin
//// wrapper over `validate_mint` and `validate_spend`. See `spec/stream.md`.
////
//// Composes three contracts-library pieces: `vesting/linear.vested_quantity`
//// (the accrual math), `authorization.is_authorized` (key or script payer and
//// payee) and `settings/utils.get_settings_datum` (pause flag and fee terms,
//// read through `protocol_settings.read`).

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, VerificationKey,
}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization
use contracts_library/vesting/linear.{vested_quantity}
use drip/types.{
  Burn, Cancel, Create, MintRedeemer, SpendRedeemer, StreamDatum, Withdraw,
  max_fee_bps,
}
use protocol_settings

/// The stream id and NFT name: `blake2b_256` of the seed's CBOR. Unique
/// because a UTxO can be spent only once.
pub fn stream_id(seed: OutputReference) -> ByteArray {
  blake2b_256(cbor.serialise(seed))
}

/// What the payee has earned by `now`: the library's linear vesting curve,
/// floored, never above `total`, non-decreasing in `now`.
pub fn earned(datum: StreamDatum, now: Int) -> Int {
  vested_quantity(datum.total, datum.start, datum.end, now)
}

/// The fee on the first `amount` units paid out in total (floor), charged to
/// the payee. Always taken on the cumulative amount, so splitting withdrawals
/// cannot round it away. It stays inside the stream UTxO and is paid once,
/// when the stream closes (final withdraw or cancel).
pub fn fee_of(datum: StreamDatum, amount: Int) -> Int {
  amount * datum.fee_bps / 10000
}

/// A cancel at `now`: the payee's share (`due` minus the fee on `due`) and the
/// whole fee to pay (the part held from earlier withdrawals plus the fee on
/// `due`).
pub fn cancel_split(datum: StreamDatum, now: Int) -> (Int, Int) {
  let earned_now = earned(datum, now)
  let due = if earned_now > datum.withdrawn {
    earned_now - datum.withdrawn
  } else {
    0
  }
  let fee = fee_of(datum, datum.withdrawn + due)
  (due - ( fee - fee_of(datum, datum.withdrawn) ), fee)
}

/// A 28-byte key or script hash.
fn hash_well_formed(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) -> bytearray.length(hash) == 28
    Script(hash) -> bytearray.length(hash) == 28
  }
}

/// 28-byte payment and stake hashes; pointer stake credentials are refused.
fn address_well_formed(address: Address) -> Bool {
  hash_well_formed(address.payment_credential) && when
    address.stake_credential
  is {
    None -> True
    Some(Inline(credential)) -> hash_well_formed(credential)
    Some(Pointer { .. }) -> False
  }
}

/// Field rules every stream datum must keep (spec "Datum").
pub fn datum_well_formed(datum: StreamDatum, own_policy: PolicyId) -> Bool {
  and {
    datum.total > 0,
    datum.start < datum.end,
    datum.withdrawn >= 0,
    datum.withdrawn <= datum.total,
    datum.deposit >= 0,
    datum.fee_bps >= 0,
    datum.fee_bps <= max_fee_bps,
    address_well_formed(datum.payer_address),
    address_well_formed(datum.payee_address),
    address_well_formed(datum.fee_address),
    // A key payee's share must go to an address that key controls.
    when datum.payee is {
      VerificationKey(_) ->
        datum.payee_address.payment_credential == datum.payee
      Script(_) -> True
    },
    if datum.asset_policy == assets.ada_policy_id {
      datum.asset_name == assets.ada_asset_name
    } else {
      datum.asset_policy != own_policy
    },
  }
}

/// The exact value a live stream UTxO holds: its NFT, the unpaid
/// `total - withdrawn` of the asset plus the fee held on what was withdrawn,
/// and the `deposit` lovelace, nothing else.
pub fn expected_value(
  datum: StreamDatum,
  own_policy: PolicyId,
  id: AssetName,
) -> Assets {
  assets.from_lovelace(datum.deposit)
    |> assets.add(
        datum.asset_policy,
        datum.asset_name,
        datum.total - datum.withdrawn + fee_of(datum, datum.withdrawn),
      )
    |> assets.add(own_policy, id, 1)
}

/// `amount` of the streamed asset as a value.
fn asset_value(datum: StreamDatum, amount: Int) -> Assets {
  assets.from_asset(datum.asset_policy, datum.asset_name, amount)
}

/// Everything sent to `address` by outputs whose inline datum is `tag`.
fn tagged_value(outputs: List<Output>, address: Address, tag: Data) -> Assets {
  list.foldl(
    outputs,
    assets.zero,
    fn(output, acc) {
      if output.address == address && output.datum == InlineDatum(tag) {
        assets.merge(acc, output.value)
      } else {
        acc
      }
    },
  )
}

/// `have` holds at least every quantity in `need`.
fn covers(have: Assets, need: Assets) -> Bool {
  list.all(
    assets.flatten(need),
    fn(entry) {
      let (policy, name, quantity) = entry
      assets.quantity_of(have, policy, name) >= quantity
    },
  )
}

/// Every required payout was made by outputs tagged with this stream's id.
/// Requirements to the same address add up, so one output can never count
/// twice (e.g. when the payee is also the fee address), and the tag stops a
/// second stream in the same transaction from counting it again.
pub fn payouts_made(
  outputs: List<Output>,
  id: AssetName,
  required: List<(Address, Assets)>,
) -> Bool {
  let tag: Data = id
  list.all(
    required,
    fn(req) {
      let (address, _) = req
      let need = list.foldl(
        required,
        assets.zero,
        fn(other, acc) {
          let (other_address, value) = other
          if other_address == address {
            assets.merge(acc, value)
          } else {
            acc
          }
        },
      )
      covers(tagged_value(outputs, address, tag), need)
    },
  )
}

/// The one output holding this stream's NFT. Fails unless there is exactly
/// one: the continuing output is found by its unique NFT, never by position.
fn continuing_output(
  outputs: List<Output>,
  own_policy: PolicyId,
  id: AssetName,
) -> Output {
  expect [output] = list.filter(
    outputs,
    fn(output) { assets.quantity_of(output.value, own_policy, id) > 0 },
  )
  output
}

/// A well-formed stream UTxO: inline datum `datum`, no reference script, the
/// exact value.
fn is_stream_output(
  output: Output,
  datum: StreamDatum,
  own_policy: PolicyId,
  id: AssetName,
) -> Bool {
  let datum_data: Data = datum
  and {
    output.datum == InlineDatum(datum_data),
    output.reference_script == None,
    output.value == expected_value(datum, own_policy, id),
  }
}

// ---------------------------------------------------------------- MINT ------

/// Mint handler. `Create` needs the Settings reference input (pause flag and
/// fee terms); `Burn` does not.
pub fn validate_mint(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  redeemer: MintRedeemer,
  own_policy: PolicyId,
  tx: Transaction,
) -> Bool {
  when redeemer is {
    Create { seed } ->
      validate_create(
        protocol_settings.read(tx, settings_policy, settings_token_name),
        seed,
        own_policy,
        tx,
      )
    Burn -> validate_burn(own_policy, tx)
  }
}

/// Create: the seed is spent, exactly one NFT named `stream_id(seed)` is
/// minted, and the one output holding it sits at this script with a valid
/// fresh datum (fee terms equal to Settings) and the exact value. Refused
/// while the protocol is paused.
pub fn validate_create(
  settings: protocol_settings.StreamSettings,
  seed: OutputReference,
  own_policy: PolicyId,
  tx: Transaction,
) -> Bool {
  let id = stream_id(seed)
  expect [Pair(minted_name, 1)] = assets.tokens(tx.mint, own_policy)
    |> dict.to_pairs()
  let output = continuing_output(tx.outputs, own_policy, id)
  expect InlineDatum(raw) = output.datum
  expect datum: StreamDatum = raw
  and {
    !settings.pause_protocol,
    minted_name == id,
    list.any(tx.inputs, fn(input) { input.output_reference == seed }),
    output.address.payment_credential == Script(own_policy),
    datum.withdrawn == 0,
    datum_well_formed(datum, own_policy),
    datum.fee_bps == settings.fee_bps,
    datum.fee_address == settings.fee_address,
    is_stream_output(output, datum, own_policy, id),
  }
}

/// Burn: only burning, one unit per name. Each spent stream checks that its
/// own NFT is among them.
pub fn validate_burn(own_policy: PolicyId, tx: Transaction) -> Bool {
  let burned = assets.tokens(tx.mint, own_policy) |> dict.to_pairs()
  burned != [] && list.all(burned, fn(pair) { pair.2nd == -1 })
}

// --------------------------------------------------------------- SPEND ------

/// Spend handler: the spent UTxO must hold exactly one NFT of this script's
/// own policy (its stream id), which proves its datum went through Create.
pub fn validate_spend(
  datum: Option<StreamDatum>,
  redeemer: SpendRedeemer,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(datum) = datum
  expect Some(own_input) = find_input(tx.inputs, own_ref)
  expect Script(own_policy) = own_input.output.address.payment_credential
  expect [Pair(id, 1)] = assets.tokens(own_input.output.value, own_policy)
    |> dict.to_pairs()
  when redeemer is {
    Withdraw { amount } ->
      validate_withdraw(datum, own_input.output, own_policy, id, amount, tx)
    Cancel -> validate_cancel(datum, own_policy, id, tx)
  }
}

/// Withdraw: the payee takes `0 < amount <= earned(lower bound) - withdrawn`.
/// Either the stream continues at the same full address with only
/// `withdrawn` updated (the fee on `amount` stays inside it), or (fully paid)
/// the NFT is burned, the whole fee goes to `fee_address` and the deposit to
/// `payer_address`, both tagged.
pub fn validate_withdraw(
  datum: StreamDatum,
  own_output: Output,
  own_policy: PolicyId,
  id: AssetName,
  amount: Int,
  tx: Transaction,
) -> Bool {
  expect
    authorization.is_authorized(
      datum.payee,
      tx.extra_signatories,
      tx.withdrawals,
    )
  // The payee's clock is the lower bound: it cannot claim the future.
  expect Finite(now) = tx.validity_range.lower_bound.bound_type
  let withdrawn = datum.withdrawn + amount
  and {
    amount > 0,
    withdrawn <= earned(datum, now),
    if withdrawn < datum.total {
      let next = StreamDatum { ..datum, withdrawn }
      let output = continuing_output(tx.outputs, own_policy, id)
      and {
        output.address == own_output.address,
        is_stream_output(output, next, own_policy, id),
      }
    } else {
      and {
        assets.quantity_of(tx.mint, own_policy, id) == -1,
        payouts_made(
          tx.outputs,
          id,
          [
            (datum.fee_address, asset_value(datum, fee_of(datum, datum.total))),
            (datum.payer_address, assets.from_lovelace(datum.deposit)),
          ],
        ),
      }
    },
  }
}

/// Cancel: the payer ends the stream. The payee gets everything earned by the
/// validity upper bound (later than the real time, so never less than
/// earned), minus the fee on it; the whole fee goes to `fee_address`; the NFT
/// is burned. The rest and the deposit go wherever the payer's signed
/// transaction sends them.
pub fn validate_cancel(
  datum: StreamDatum,
  own_policy: PolicyId,
  id: AssetName,
  tx: Transaction,
) -> Bool {
  expect
    authorization.is_authorized(
      datum.payer,
      tx.extra_signatories,
      tx.withdrawals,
    )
  expect Finite(now) = tx.validity_range.upper_bound.bound_type
  let (share, fee) = cancel_split(datum, now)
  and {
    assets.quantity_of(tx.mint, own_policy, id) == -1,
    payouts_made(
      tx.outputs,
      id,
      [
        (datum.payee_address, asset_value(datum, share)),
        (datum.fee_address, asset_value(datum, fee)),
      ],
    ),
  }
}
