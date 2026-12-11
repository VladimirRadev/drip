//// Tests for `drip/stream`: one positive control per action, then each attack
//// from `spec/stream.md` "Security model" as a named test that mutates exactly
//// one thing of a valid transaction. Numbered comments map to the spec list.

use aiken/fuzz
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use cardano/address.{
  Address, Pointer, Script, VerificationKey, from_script, from_verification_key,
  with_delegation_key,
}
use cardano/assets.{Assets}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use drip/stream.{
  earned, expected_value, fee_of, stream_id, validate_mint, validate_spend,
}
use drip/types.{
  Burn, Cancel, Create, SpendRedeemer, StreamDatum, Withdraw, max_fee_bps,
}
use protocol_settings.{ProtocolSettings, StreamSettings}

// ------------------------------------------------------------- fixtures ----

const own_policy = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

const settings_token_name = "settings"

const payer_key = #"01010101010101010101010101010101010101010101010101010101"

const payer_stake = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

const payee_key = #"02020202020202020202020202020202020202020202020202020202"

const other_key = #"03030303030303030303030303030303030303030303030303030303"

const fee_key = #"0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f"

const auth_script = #"22222222222222222222222222222222222222222222222222222222"

const token_policy = #"77777777777777777777777777777777777777777777777777777777"

const token_name = "USDM"

const t0 = 1_700_000_000_000

const duration = 1_000_000

fn payer_address() -> Address {
  from_verification_key(payer_key) |> with_delegation_key(payer_stake)
}

fn payee_address() -> Address {
  from_verification_key(payee_key)
}

fn fee_address() -> Address {
  from_verification_key(fee_key)
}

/// Streams sit at the script with the payer's stake credential, so the locked
/// ada keeps earning the payer's staking rewards.
fn stream_address() -> Address {
  from_script(own_policy) |> with_delegation_key(payer_stake)
}

fn seed(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e",
    output_index: i,
  }
}

fn stream_ref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"abababababababababababababababababababababababababababababababab",
    output_index: i,
  }
}

/// 1,000 ADA over 1,000 s (1,000 lovelace per ms), 0.5% fee.
fn ada_stream() -> StreamDatum {
  StreamDatum {
    payer: VerificationKey(payer_key),
    payer_address: payer_address(),
    payee: VerificationKey(payee_key),
    payee_address: payee_address(),
    asset_policy: "",
    asset_name: "",
    total: 1_000_000_000,
    start: t0,
    end: t0 + duration,
    withdrawn: 0,
    deposit: 2_000_000,
    fee_bps: 50,
    fee_address: fee_address(),
  }
}

fn token_stream() -> StreamDatum {
  StreamDatum {
    ..ada_stream(),
    asset_policy: token_policy,
    asset_name: token_name,
    total: 5_000_000,
  }
}

fn id(i: Int) -> ByteArray {
  stream_id(seed(i))
}

fn stream_output(d: StreamDatum, i: Int) -> Output {
  Output {
    address: stream_address(),
    value: expected_value(d, own_policy, id(i)),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn stream_input(d: StreamDatum, i: Int) -> Input {
  Input { output_reference: stream_ref(i), output: stream_output(d, i) }
}

fn key_input(ref: OutputReference) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: payer_address(),
      value: assets.from_lovelace(10_000_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// `amount` of the stream's asset (plus 2 ADA for a token) to `address`,
/// tagged with stream `i`'s id.
fn payout(address: Address, d: StreamDatum, amount: Int, i: Int) -> Output {
  let value = if d.asset_policy == "" {
    assets.from_lovelace(amount)
  } else {
    assets.from_lovelace(2_000_000)
      |> assets.add(d.asset_policy, d.asset_name, amount)
  }
  let tag: Data = id(i)
  Output { address, value, datum: InlineDatum(tag), reference_script: None }
}

fn settings_input(paused: Bool, fee_bps: Int) -> Input {
  let current: Data = ProtocolSettings {
    params: StreamSettings {
      pause_protocol: paused,
      fee_bps,
      fee_address: fee_address(),
    },
  }
  Input {
    output_reference: seed(99),
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn valid_from(now: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(now), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: True,
    },
  }
}

fn valid_until(now: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound {
      bound_type: NegativeInfinity,
      is_inclusive: True,
    },
    upper_bound: IntervalBound { bound_type: Finite(now), is_inclusive: False },
  }
}

// ------------------------------------------------------ tx builders ----

fn create_tx(d: StreamDatum, paused: Bool) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [key_input(seed(0))],
    reference_inputs: [settings_input(paused, d.fee_bps)],
    outputs: [stream_output(d, 0)],
    mint: assets.from_asset(own_policy, id(0), 1),
  }
}

fn run_create(tx: Transaction) -> Bool {
  validate_mint(
    settings_policy,
    settings_token_name,
    Create { seed: seed(0) },
    own_policy,
    tx,
  )
}

/// The outputs a correct withdraw of `amount` from stream `i` needs: a
/// partial withdraw only the continuing output (the fee stays inside it); the
/// final one the deposit refund and the whole fee, once.
fn withdraw_outputs(d: StreamDatum, amount: Int, i: Int) -> List<Output> {
  let withdrawn = d.withdrawn + amount
  if withdrawn < d.total {
    [stream_output(StreamDatum { ..d, withdrawn }, i)]
  } else {
    let fee = fee_of(d, d.total)
    let fee_out = if fee > 0 {
      [payout(fee_address(), d, fee, i)]
    } else {
      []
    }
    let tag: Data = id(i)
    [
      Output {
        address: d.payer_address,
        value: assets.from_lovelace(d.deposit),
        datum: InlineDatum(tag),
        reference_script: None,
      },
      ..fee_out
    ]
  }
}

fn withdraw_tx(d: StreamDatum, amount: Int, now: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [stream_input(d, 0)],
    outputs: withdraw_outputs(d, amount, 0),
    mint: if d.withdrawn + amount >= d.total {
      assets.from_asset(own_policy, id(0), -1)
    } else {
      assets.zero
    },
    extra_signatories: [payee_key],
    validity_range: valid_from(now),
  }
}

fn run_spend(d: StreamDatum, redeemer: SpendRedeemer, tx: Transaction) -> Bool {
  validate_spend(Some(d), redeemer, stream_ref(0), tx)
}

fn run_withdraw(d: StreamDatum, amount: Int, tx: Transaction) -> Bool {
  run_spend(d, Withdraw { amount }, tx)
}

fn due_at(d: StreamDatum, now: Int) -> Int {
  let e = earned(d, now)
  if e > d.withdrawn {
    e - d.withdrawn
  } else {
    0
  }
}

/// The outputs a correct cancel of stream `i` at upper bound `now` needs:
/// the payee's share net of the fee on `due`, and the whole fee (the part held
/// from earlier withdrawals plus the fee on `due`).
fn cancel_outputs(d: StreamDatum, now: Int, i: Int) -> List<Output> {
  let due = due_at(d, now)
  let fee = fee_of(d, d.withdrawn + due)
  let share = due - ( fee - fee_of(d, d.withdrawn) )
  let payee_out = if share > 0 {
    [payout(d.payee_address, d, share, i)]
  } else {
    []
  }
  let fee_out = if fee > 0 {
    [payout(d.fee_address, d, fee, i)]
  } else {
    []
  }
  // The payer's own refund is free-form: here an untagged output.
  [
    Output {
      address: d.payer_address,
      value: assets.from_lovelace(1),
      datum: NoDatum,
      reference_script: None,
    },
    ..payee_out
  ]
    |> concat(fee_out)
}

fn concat(a: List<Output>, b: List<Output>) -> List<Output> {
  when a is {
    [] -> b
    [x, ..rest] -> [x, ..concat(rest, b)]
  }
}

fn cancel_tx(d: StreamDatum, now: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [stream_input(d, 0)],
    outputs: cancel_outputs(d, now, 0),
    mint: assets.from_asset(own_policy, id(0), -1),
    extra_signatories: [payer_key],
    validity_range: valid_until(now),
  }
}

fn mid() -> Int {
  t0 + duration / 4
}

// -------------------------------------------------- positive controls ----

test create_ada_stream_succeeds() {
  run_create(create_tx(ada_stream(), False))
}

test create_token_stream_succeeds() {
  run_create(create_tx(token_stream(), False))
}

test create_zero_fee_stream_succeeds() {
  run_create(create_tx(StreamDatum { ..ada_stream(), fee_bps: 0 }, False))
}

test withdraw_accrued_succeeds() {
  // 250 ADA earned at a quarter; take 100 ADA (fee 0.5 ADA).
  let d = ada_stream()
  run_withdraw(d, 100_000_000, withdraw_tx(d, 100_000_000, mid()))
}

test withdraw_exactly_earned_succeeds() {
  let d = StreamDatum { ..ada_stream(), withdrawn: 50_000_000 }
  run_withdraw(d, 200_000_000, withdraw_tx(d, 200_000_000, mid()))
}

test withdraw_token_stream_succeeds() {
  let d = token_stream()
  run_withdraw(d, 1_000_000, withdraw_tx(d, 1_000_000, mid()))
}

test final_withdraw_burns_and_refunds_deposit() {
  let d = StreamDatum { ..ada_stream(), withdrawn: 400_000_000 }
  run_withdraw(d, 600_000_000, withdraw_tx(d, 600_000_000, t0 + duration))
}

test cancel_pays_payee_earned_at_upper_bound() {
  let d = StreamDatum { ..ada_stream(), withdrawn: 100_000_000 }
  run_spend(d, Cancel, cancel_tx(d, mid()))
}

test cancel_before_start_needs_no_payout() {
  let d = ada_stream()
  run_spend(d, Cancel, cancel_tx(d, t0 - 5_000))
}

test cancel_after_end_pays_everything_left() {
  let d = StreamDatum { ..ada_stream(), withdrawn: 300_000_000 }
  run_spend(d, Cancel, cancel_tx(d, t0 + 2 * duration))
}

test cancel_token_stream_succeeds() {
  let d = token_stream()
  run_spend(d, Cancel, cancel_tx(d, mid()))
}

test burn_handler_accepts_burns() {
  validate_mint(
    settings_policy,
    settings_token_name,
    Burn,
    own_policy,
    cancel_tx(ada_stream(), mid()),
  )
}

// ------------------------------------- 1. earned: bounded and monotonic ----

fn schedule() -> Fuzzer<(Int, Int, Int, Int, Int)> {
  fuzz.int_between(1, 1_000_000_000_000_000)
    |> fuzz.and_then(
        fn(total) {
          fuzz.int_between(0, 2_000_000_000_000)
            |> fuzz.and_then(
                fn(start) {
                  fuzz.int_between(start + 1, start + 100_000_000_000)
                    |> fuzz.and_then(
                        fn(end) {
                          fuzz.both(
                            fuzz.int_between(start - 1_000, end + 1_000),
                            fuzz.int_between(start - 1_000, end + 1_000),
                          )
                            |> fuzz.map(
                                fn(nows) {
                                  let (a, b) = nows
                                  (total, start, end, a, b)
                                },
                              )
                        },
                      )
                },
              )
        },
      )
}

fn with_schedule(total: Int, start: Int, end: Int) -> StreamDatum {
  StreamDatum { ..ada_stream(), total, start, end }
}

test prop_earned_never_exceeds_total(s via schedule()) {
  let (total, start, end, now, _) = s
  let e = earned(with_schedule(total, start, end), now)
  e >= 0 && e <= total
}

test prop_earned_never_decreases(s via schedule()) {
  let (total, start, end, a, b) = s
  let d = with_schedule(total, start, end)
  if a <= b {
    earned(d, a) <= earned(d, b)
  } else {
    earned(d, b) <= earned(d, a)
  }
}

// ------------------------- 2. withdraw: amount, bounds and rounding ----

test withdraw_above_earned_fails() fail {
  let d = ada_stream()
  run_withdraw(d, 250_000_001, withdraw_tx(d, 250_000_001, mid()))
}

test withdraw_above_earned_minus_withdrawn_fails() fail {
  let d = StreamDatum { ..ada_stream(), withdrawn: 200_000_000 }
  run_withdraw(d, 50_000_001, withdraw_tx(d, 50_000_001, mid()))
}

test withdraw_before_start_fails() fail {
  let d = ada_stream()
  run_withdraw(d, 1, withdraw_tx(d, 1, t0))
}

test withdraw_zero_amount_fails() fail {
  let d = ada_stream()
  run_withdraw(d, 0, withdraw_tx(d, 0, mid()))
}

test withdraw_negative_amount_fails() fail {
  let d = StreamDatum { ..ada_stream(), withdrawn: 100_000_000 }
  run_withdraw(d, -50_000_000, withdraw_tx(d, -50_000_000, mid()))
}

test withdraw_infinite_lower_bound_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    validity_range: valid_until(mid()),
  }
  run_withdraw(d, 100_000_000, tx)
}

test withdraw_without_payee_signature_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    extra_signatories: [payer_key, other_key],
  }
  run_withdraw(d, 100_000_000, tx)
}

/// Rounding can never over-release: withdrawing exactly `earned` passes and
/// one more unit fails, for random schedules and times.
test prop_withdraw_rounding_never_over_releases(s via schedule()) {
  let (total, start, end, now, _) = s
  let d = StreamDatum { ..with_schedule(total, start, end), fee_bps: 0 }
  let e = earned(d, now)
  let exact_ok = if e > 0 {
    run_withdraw(d, e, withdraw_tx(d, e, now))
  } else {
    True
  }
  exact_ok && !run_withdraw(d, e + 1, withdraw_tx(d, e + 1, now))
}

// ------------------------------------------------------- 3. cancel split ----

test cancel_underpaying_payee_fails() fail {
  let d = ada_stream()
  let due = due_at(d, mid())
  let short = payout(payee_address(), d, due - fee_of(d, due) - 1, 0)
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: [short, payout(fee_address(), d, fee_of(d, due), 0)],
  }
  run_spend(d, Cancel, tx)
}

test cancel_paying_payee_at_earlier_time_fails() fail {
  // Payout sized for one second before the upper bound.
  let d = ada_stream()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: cancel_outputs(d, mid() - 1_000, 0),
  }
  run_spend(d, Cancel, tx)
}

test cancel_infinite_upper_bound_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    validity_range: valid_from(mid()),
  }
  run_spend(d, Cancel, tx)
}

test cancel_without_burn_fails() fail {
  let d = ada_stream()
  let tx = Transaction { ..cancel_tx(d, mid()), mint: assets.zero }
  run_spend(d, Cancel, tx)
}

test cancel_without_payer_signature_fails() fail {
  let d = ada_stream()
  let tx = Transaction { ..cancel_tx(d, mid()), extra_signatories: [payee_key] }
  run_spend(d, Cancel, tx)
}

test cancel_payout_to_other_address_fails() fail {
  let d = ada_stream()
  let due = due_at(d, mid())
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: [
      payout(payer_address(), d, due - fee_of(d, due), 0),
      payout(fee_address(), d, fee_of(d, due), 0),
    ],
  }
  run_spend(d, Cancel, tx)
}

/// For random schedules and cancel times, the exact payout passes and one
/// unit less fails.
test prop_cancel_payee_gets_at_least_earned(s via schedule()) {
  let (total, start, end, now, _) = s
  let d = with_schedule(total, start, end)
  let due = due_at(d, now)
  let share = due - fee_of(d, due)
  let exact = run_spend(d, Cancel, cancel_tx(d, now))
  let short_tx = Transaction {
    ..cancel_tx(d, now),
    outputs: [
      payout(payee_address(), d, share - 1, 0),
      payout(fee_address(), d, fee_of(d, due), 0),
    ],
  }
  exact && ( share <= 0 || !run_spend(d, Cancel, short_tx) )
}

// --------------------------------------------- 4. double satisfaction ----

fn two_stream_cancel(pay_second: Bool) -> Transaction {
  let d = ada_stream()
  let both = concat(cancel_outputs(d, mid(), 0), cancel_outputs(d, mid(), 1))
  let outputs = if pay_second {
    both
  } else {
    // Drop the second stream's payee payout: only stream 0's output pays.
    cancel_outputs(d, mid(), 0)
      |> concat([payout(fee_address(), d, fee_of(d, due_at(d, mid())), 1)])
  }
  Transaction {
    ..placeholder,
    inputs: [stream_input(d, 0), stream_input(d, 1)],
    outputs,
    mint: assets.from_asset(own_policy, id(0), -1)
      |> assets.add(own_policy, id(1), -1),
    extra_signatories: [payer_key],
    validity_range: valid_until(mid()),
  }
}

test two_streams_cancelled_with_own_payouts_succeeds() {
  let d = ada_stream()
  let tx = two_stream_cancel(True)
  validate_spend(Some(d), Cancel, stream_ref(0), tx) && validate_spend(
    Some(d),
    Cancel,
    stream_ref(1),
    tx,
  )
}

test double_satisfaction_one_payout_for_two_streams_fails() fail {
  let d = ada_stream()
  validate_spend(Some(d), Cancel, stream_ref(1), two_stream_cancel(False))
}

test double_satisfaction_untagged_payout_fails() fail {
  // One big untagged output to the payee, enough for both streams.
  let d = ada_stream()
  let due = due_at(d, mid())
  let tx = Transaction {
    ..two_stream_cancel(True),
    outputs: [
      Output {
        address: payee_address(),
        value: assets.from_lovelace(2 * due),
        datum: NoDatum,
        reference_script: None,
      },
      payout(fee_address(), d, fee_of(d, due), 0),
      payout(fee_address(), d, fee_of(d, due), 1),
    ],
  }
  validate_spend(Some(d), Cancel, stream_ref(0), tx)
}

test payee_as_fee_address_needs_both_amounts() fail {
  // payee_address == fee_address: one output covering only the larger of the
  // two requirements must not satisfy both.
  let d = StreamDatum { ..ada_stream(), payee_address: fee_address() }
  let due = due_at(d, mid())
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: [payout(fee_address(), d, due - fee_of(d, due), 0)],
  }
  run_spend(d, Cancel, tx)
}

// ------------------------- 5. datum tampering on the continuing output ----

fn tampered_withdraw(d: StreamDatum, next: StreamDatum) -> Bool {
  let amount = 100_000_000
  let tx = Transaction {
    ..withdraw_tx(d, amount, mid()),
    outputs: [stream_output(next, 0)],
  }
  run_withdraw(d, amount, tx)
}

fn next_of(d: StreamDatum) -> StreamDatum {
  StreamDatum { ..d, withdrawn: d.withdrawn + 100_000_000 }
}

test tamper_rate_total_fails() fail {
  let d = ada_stream()
  tampered_withdraw(d, StreamDatum { ..next_of(d), total: 2_000_000_000 })
}

test tamper_start_fails() fail {
  let d = ada_stream()
  tampered_withdraw(d, StreamDatum { ..next_of(d), start: t0 - 500_000 })
}

test tamper_end_fails() fail {
  let d = ada_stream()
  tampered_withdraw(d, StreamDatum { ..next_of(d), end: t0 + 10 })
}

test tamper_payee_fails() fail {
  let d = ada_stream()
  tampered_withdraw(
    d,
    StreamDatum { ..next_of(d), payee: VerificationKey(other_key) },
  )
}

test tamper_payee_address_fails() fail {
  let d = ada_stream()
  tampered_withdraw(
    d,
    StreamDatum {
      ..next_of(d),
      payee_address: from_verification_key(other_key),
    },
  )
}

test tamper_payer_fails() fail {
  let d = ada_stream()
  tampered_withdraw(
    d,
    StreamDatum { ..next_of(d), payer: VerificationKey(payee_key) },
  )
}

test tamper_payer_address_fails() fail {
  let d = ada_stream()
  tampered_withdraw(
    d,
    StreamDatum {
      ..next_of(d),
      payer_address: from_verification_key(payee_key),
    },
  )
}

test tamper_asset_fails() fail {
  let d = ada_stream()
  tampered_withdraw(
    d,
    StreamDatum {
      ..next_of(d),
      asset_policy: token_policy,
      asset_name: token_name,
    },
  )
}

test tamper_deposit_fails() fail {
  let d = ada_stream()
  tampered_withdraw(d, StreamDatum { ..next_of(d), deposit: 0 })
}

test tamper_fee_fails() fail {
  let d = ada_stream()
  tampered_withdraw(d, StreamDatum { ..next_of(d), fee_bps: 0 })
}

test tamper_fee_address_fails() fail {
  let d = ada_stream()
  tampered_withdraw(
    d,
    StreamDatum { ..next_of(d), fee_address: from_verification_key(payee_key) },
  )
}

test tamper_withdrawn_under_count_fails() fail {
  let d = ada_stream()
  tampered_withdraw(d, StreamDatum { ..next_of(d), withdrawn: 1 })
}

test continuing_output_datum_hash_fails() fail {
  let d = ada_stream()
  let next = next_of(d)
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [Output { ..stream_output(next, 0), datum: DatumHash(#"00") }],
  }
  run_withdraw(d, 100_000_000, tx)
}

test continuing_output_reference_script_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [
      Output {
        ..stream_output(next_of(d), 0),
        reference_script: Some(own_policy),
      },
    ],
  }
  run_withdraw(d, 100_000_000, tx)
}

test final_withdraw_without_burn_keeping_nft_fails() fail {
  // Takes the last unit and makes every payout, but keeps the NFT in a
  // "continuing" output instead of burning it: only the burn is missing.
  let d = StreamDatum { ..ada_stream(), withdrawn: 400_000_000 }
  let amount = 600_000_000
  let tx = Transaction {
    ..withdraw_tx(d, amount, t0 + duration),
    outputs: [
      stream_output(StreamDatum { ..d, withdrawn: d.total }, 0),
      ..withdraw_outputs(d, amount, 0)
    ],
    mint: assets.zero,
  }
  run_withdraw(d, amount, tx)
}

test final_withdraw_without_deposit_refund_fails() fail {
  let d = StreamDatum { ..ada_stream(), withdrawn: 400_000_000 }
  let amount = 600_000_000
  let tx = Transaction {
    ..withdraw_tx(d, amount, t0 + duration),
    outputs: [payout(fee_address(), d, fee_of(d, d.total), 0)],
  }
  run_withdraw(d, amount, tx)
}

test final_withdraw_untagged_deposit_refund_fails() fail {
  let d = StreamDatum { ..ada_stream(), withdrawn: 400_000_000 }
  let amount = 600_000_000
  let tx = Transaction {
    ..withdraw_tx(d, amount, t0 + duration),
    outputs: [
      Output {
        address: d.payer_address,
        value: assets.from_lovelace(d.deposit),
        datum: NoDatum,
        reference_script: None,
      },
      payout(fee_address(), d, fee_of(d, d.total), 0),
    ],
  }
  run_withdraw(d, amount, tx)
}

// ------------------------------- 6. stake credential of the continuation ----

test continuing_output_other_stake_credential_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [
      Output {
        ..stream_output(next_of(d), 0),
        address: from_script(own_policy) |> with_delegation_key(other_key),
      },
    ],
  }
  run_withdraw(d, 100_000_000, tx)
}

test continuing_output_no_stake_credential_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [
      Output {
        ..stream_output(next_of(d), 0),
        address: from_script(own_policy),
      },
    ],
  }
  run_withdraw(d, 100_000_000, tx)
}

test continuing_output_to_payee_key_fails() fail {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [
      Output { ..stream_output(next_of(d), 0), address: payee_address() },
    ],
  }
  run_withdraw(d, 100_000_000, tx)
}

// -------------------------------------------------------- 7. NFT forging ----

test create_without_seed_fails() fail {
  run_create(
    Transaction {
      ..create_tx(ada_stream(), False),
      inputs: [key_input(seed(1))],
    },
  )
}

test create_minting_two_fails() fail {
  run_create(
    Transaction {
      ..create_tx(ada_stream(), False),
      mint: assets.from_asset(own_policy, id(0), 2),
    },
  )
}

test create_minting_extra_name_fails() fail {
  run_create(
    Transaction {
      ..create_tx(ada_stream(), False),
      mint: assets.from_asset(own_policy, id(0), 1)
        |> assets.add(own_policy, "x", 1),
    },
  )
}

test create_with_wrong_name_fails() fail {
  let d = ada_stream()
  let out = Output {
    ..stream_output(d, 0),
    value: expected_value(d, own_policy, "forged"),
  }
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [out],
      mint: assets.from_asset(own_policy, "forged", 1),
    },
  )
}

test create_to_foreign_address_fails() fail {
  let d = ada_stream()
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [Output { ..stream_output(d, 0), address: payer_address() }],
    },
  )
}

test create_to_other_script_fails() fail {
  let d = ada_stream()
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [
        Output { ..stream_output(d, 0), address: from_script(auth_script) },
      ],
    },
  )
}

test create_with_withdrawn_set_fails() fail {
  run_create(create_tx(StreamDatum { ..ada_stream(), withdrawn: 1 }, False))
}

test create_with_start_not_before_end_fails() fail {
  run_create(create_tx(StreamDatum { ..ada_stream(), end: t0 }, False))
}

test create_with_zero_total_fails() fail {
  run_create(create_tx(StreamDatum { ..ada_stream(), total: 0 }, False))
}

test create_with_negative_deposit_fails() fail {
  run_create(create_tx(StreamDatum { ..ada_stream(), deposit: -1 }, False))
}

test create_streaming_own_nft_policy_fails() fail {
  run_create(
    create_tx(
      StreamDatum {
        ..token_stream(),
        asset_policy: own_policy,
        asset_name: "x",
      },
      False,
    ),
  )
}

test create_ada_with_asset_name_fails() fail {
  run_create(create_tx(StreamDatum { ..ada_stream(), asset_name: "x" }, False))
}

test create_with_datum_hash_fails() fail {
  let d = ada_stream()
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [Output { ..stream_output(d, 0), datum: DatumHash(#"00") }],
    },
  )
}

test create_with_reference_script_fails() fail {
  let d = ada_stream()
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [
        Output { ..stream_output(d, 0), reference_script: Some(own_policy) },
      ],
    },
  )
}

test create_underfunded_fails() fail {
  let d = ada_stream()
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [
        Output {
          ..stream_output(d, 0),
          value: expected_value(
            StreamDatum { ..d, total: d.total - 1 },
            own_policy,
            id(0),
          ),
        },
      ],
    },
  )
}

test burn_redeemer_minting_fails() fail {
  validate_mint(
    settings_policy,
    settings_token_name,
    Burn,
    own_policy,
    Transaction { ..placeholder, mint: assets.from_asset(own_policy, id(0), 1) },
  )
}

test burn_redeemer_burning_two_of_one_name_fails() fail {
  validate_mint(
    settings_policy,
    settings_token_name,
    Burn,
    own_policy,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(own_policy, id(0), -2),
    },
  )
}

test spend_without_stream_nft_fails() fail {
  let d = ada_stream()
  let bare = Input {
    output_reference: stream_ref(0),
    output: Output {
      ..stream_output(d, 0),
      value: assets.from_lovelace(5_000_000),
    },
  }
  run_spend(d, Cancel, Transaction { ..cancel_tx(d, mid()), inputs: [bare] })
}

test spend_without_datum_fails() fail {
  let d = ada_stream()
  validate_spend(None, Cancel, stream_ref(0), cancel_tx(d, mid()))
}

// ---------------------------------------------------- 8. foreign tokens ----

fn with_dust(value: Assets) -> Assets {
  assets.add(value, token_policy, "dust", 1)
}

test create_with_foreign_token_fails() fail {
  let d = ada_stream()
  let out = stream_output(d, 0)
  run_create(
    Transaction {
      ..create_tx(d, False),
      outputs: [Output { ..out, value: with_dust(out.value) }],
    },
  )
}

test continuing_output_with_foreign_token_fails() fail {
  let d = ada_stream()
  let out = stream_output(next_of(d), 0)
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [Output { ..out, value: with_dust(out.value) }],
  }
  run_withdraw(d, 100_000_000, tx)
}

test continuing_output_with_extra_ada_fails() fail {
  let d = ada_stream()
  let out = stream_output(next_of(d), 0)
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [Output { ..out, value: assets.add(out.value, "", "", 1) }],
  }
  run_withdraw(d, 100_000_000, tx)
}

test token_stream_continuing_output_short_fails() fail {
  let d = token_stream()
  let out = stream_output(StreamDatum { ..d, withdrawn: 1_000_000 }, 0)
  let tx = Transaction {
    ..withdraw_tx(d, 1_000_000, mid()),
    outputs: [
      Output {
        ..out,
        value: assets.add(out.value, token_policy, token_name, -1),
      },
      payout(fee_address(), d, fee_of(d, 1_000_000), 0),
    ],
  }
  run_withdraw(d, 1_000_000, tx)
}

// ------------------------------------------------------------------ 9. fee ----

/// A partial withdraw of 100 ADA from the 1,000 ADA stream at 0.5%: the fee
/// stays inside the stream UTxO, so no fee output is needed.
fn partial_fee_test(continuing: Output) -> Bool {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    outputs: [continuing],
  }
  run_withdraw(d, 100_000_000, tx)
}

test partial_withdraw_needs_no_fee_output_succeeds() {
  partial_fee_test(stream_output(next_of(ada_stream()), 0))
}

test withdraw_taking_the_held_fee_fails() fail {
  // The continuation holds the unpaid rest but not the 0.5 ADA fee.
  let next = next_of(ada_stream())
  partial_fee_test(
    Output {
      ..stream_output(next, 0),
      value: expected_value(next, own_policy, id(0))
        |> assets.add("", "", -fee_of(next, next.withdrawn)),
    },
  )
}

/// The premise of the next test, checked where it can actually fail: a `fail`
/// test also passes when an `expect` or a `False` premise fails, so the
/// premise is asserted in a normal test instead.
test split_withdrawals_fee_premise() {
  let d = ada_stream()
  fee_of(d, 199) == 0 && fee_of(d, 398) == 1
}

test split_withdrawals_cannot_dodge_the_fee() fail {
  // 199 lovelace at a time has a floored per-withdraw fee of 0. The fee is on
  // the cumulative amount, so the second withdraw must hold fee_of(398) = 1
  // (premise checked in split_withdrawals_fee_premise).
  let d = StreamDatum { ..ada_stream(), withdrawn: 199 }
  let next = StreamDatum { ..d, withdrawn: 398 }
  let no_fee_value = expected_value(
    StreamDatum { ..next, fee_bps: 0 },
    own_policy,
    id(0),
  )
  let tx = Transaction {
    ..withdraw_tx(d, 199, mid()),
    outputs: [Output { ..stream_output(next, 0), value: no_fee_value }],
  }
  run_withdraw(d, 199, tx)
}

/// The final withdraw (the last 600 of 1,000 ADA) with the tagged deposit
/// refund and `fee_out`. The whole fee is fee_of(1,000 ADA) = 5 ADA.
fn final_fee_test(d: StreamDatum, amount: Int, fee_out: List<Output>) -> Bool {
  let tag: Data = id(0)
  let refund = Output {
    address: d.payer_address,
    value: assets.from_lovelace(d.deposit),
    datum: InlineDatum(tag),
    reference_script: None,
  }
  let tx = Transaction {
    ..withdraw_tx(d, amount, t0 + duration),
    outputs: [refund, ..fee_out],
  }
  run_withdraw(d, amount, tx)
}

fn last_part() -> StreamDatum {
  StreamDatum { ..ada_stream(), withdrawn: 400_000_000 }
}

test final_withdraw_pays_the_whole_fee_once_succeeds() {
  final_fee_test(
    last_part(),
    600_000_000,
    [payout(fee_address(), ada_stream(), 5_000_000, 0)],
  )
}

test final_withdraw_fee_missing_fails() fail {
  final_fee_test(last_part(), 600_000_000, [])
}

test final_withdraw_fee_only_on_last_amount_fails() fail {
  // fee_of(600 ADA) = 3 ADA instead of fee_of(1,000 ADA) = 5 ADA.
  final_fee_test(
    last_part(),
    600_000_000,
    [payout(fee_address(), ada_stream(), 3_000_000, 0)],
  )
}

test final_withdraw_fee_short_by_one_fails() fail {
  final_fee_test(
    last_part(),
    600_000_000,
    [payout(fee_address(), ada_stream(), 4_999_999, 0)],
  )
}

test final_withdraw_fee_to_wrong_address_fails() fail {
  final_fee_test(
    last_part(),
    600_000_000,
    [payout(payee_address(), ada_stream(), 5_000_000, 0)],
  )
}

test final_withdraw_fee_untagged_fails() fail {
  final_fee_test(
    last_part(),
    600_000_000,
    [
      Output {
        address: fee_address(),
        value: assets.from_lovelace(5_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    ],
  )
}

test final_withdraw_fee_tagged_for_other_stream_fails() fail {
  final_fee_test(
    last_part(),
    600_000_000,
    [payout(fee_address(), ada_stream(), 5_000_000, 1)],
  )
}

test token_final_withdraw_fee_paid_in_ada_fails() fail {
  // The fee on a token stream is in the token: fee_of(5,000,000) = 25,000.
  let d = StreamDatum { ..token_stream(), withdrawn: 4_000_000 }
  let tag: Data = id(0)
  final_fee_test(
    d,
    1_000_000,
    [
      Output {
        address: fee_address(),
        value: assets.from_lovelace(50_000_000),
        datum: InlineDatum(tag),
        reference_script: None,
      },
    ],
  )
}

test token_final_withdraw_fee_in_token_succeeds() {
  let d = StreamDatum { ..token_stream(), withdrawn: 4_000_000 }
  final_fee_test(d, 1_000_000, [payout(fee_address(), d, 25_000, 0)])
}

/// 100 ADA already withdrawn (0.5 ADA fee held), cancelled at mid(): due is
/// 150 ADA; the whole fee is fee_of(250 ADA) = 1.25 ADA; the payee pays only
/// the fee on its 150 ADA, so it gets 149.25 ADA.
fn held() -> StreamDatum {
  StreamDatum { ..ada_stream(), withdrawn: 100_000_000 }
}

test cancel_pays_the_fee_held_from_earlier_withdrawals_succeeds() {
  run_spend(held(), Cancel, cancel_tx(held(), mid()))
}

test cancel_fee_without_held_part_fails() fail {
  let d = held()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: [
      payout(payee_address(), d, 149_250_000, 0),
      payout(fee_address(), d, 750_000, 0),
    ],
  }
  run_spend(d, Cancel, tx)
}

test cancel_charging_payee_the_held_fee_again_fails() fail {
  let d = held()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: [
      payout(payee_address(), d, 148_750_000, 0),
      payout(fee_address(), d, 1_250_000, 0),
    ],
  }
  run_spend(d, Cancel, tx)
}

test cancel_fee_missing_fails() fail {
  let d = ada_stream()
  let due = due_at(d, mid())
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    outputs: [payout(payee_address(), d, due - fee_of(d, due), 0)],
  }
  run_spend(d, Cancel, tx)
}

test create_with_negative_fee_fails() fail {
  // Settings carry the same -1, so only the `fee_bps >= 0` rule can refuse it.
  run_create(create_tx(StreamDatum { ..ada_stream(), fee_bps: -1 }, False))
}

test create_fee_above_cap_fails() fail {
  run_create(
    create_tx(StreamDatum { ..ada_stream(), fee_bps: max_fee_bps + 1 }, False),
  )
}

test create_fee_below_settings_fails() fail {
  let d = ada_stream()
  run_create(
    Transaction {
      ..create_tx(StreamDatum { ..d, fee_bps: 0 }, False),
      reference_inputs: [settings_input(False, 50)],
    },
  )
}

test create_fee_address_not_settings_fails() fail {
  run_create(
    create_tx(
      StreamDatum { ..ada_stream(), fee_address: payee_address() },
      False,
    ),
  )
}

test create_without_settings_reference_fails() fail {
  run_create(
    Transaction { ..create_tx(ada_stream(), False), reference_inputs: [] },
  )
}

// ---------------------------------------------------------------- 10. pause ----

test create_while_paused_fails() fail {
  run_create(create_tx(ada_stream(), True))
}

test withdraw_while_paused_succeeds() {
  let d = ada_stream()
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    reference_inputs: [settings_input(True, 50)],
  }
  run_withdraw(d, 100_000_000, tx)
}

test cancel_while_paused_succeeds() {
  let d = ada_stream()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    reference_inputs: [settings_input(True, 50)],
  }
  run_spend(d, Cancel, tx)
}

// ---------------------------------------- 11. script payer (withdraw-0) ----

fn script_payer() -> StreamDatum {
  StreamDatum { ..ada_stream(), payer: Script(auth_script) }
}

test script_payer_cancel_with_withdraw_zero_succeeds() {
  let d = script_payer()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    extra_signatories: [],
    withdrawals: [Pair(Script(auth_script), 0)],
  }
  run_spend(d, Cancel, tx)
}

test script_payer_cancel_without_withdrawal_fails() fail {
  let d = script_payer()
  let tx = Transaction {
    ..cancel_tx(d, mid()),
    extra_signatories: [payer_key, auth_script],
  }
  run_spend(d, Cancel, tx)
}

test script_payee_withdraw_with_withdraw_zero_succeeds() {
  let d = StreamDatum { ..ada_stream(), payee: Script(auth_script) }
  let tx = Transaction {
    ..withdraw_tx(d, 100_000_000, mid()),
    extra_signatories: [],
    withdrawals: [Pair(Script(auth_script), 0)],
  }
  run_withdraw(d, 100_000_000, tx)
}

test payee_cannot_cancel_fails() fail {
  let d = ada_stream()
  let tx = Transaction { ..cancel_tx(d, mid()), extra_signatories: [payee_key] }
  run_spend(d, Cancel, tx)
}

// ------------------------------- 12. payee address bound to the payee key ----

test create_payee_address_not_payee_key_fails() fail {
  // The payer names the payee's key but routes the cancel share to itself.
  run_create(
    create_tx(
      StreamDatum { ..ada_stream(), payee_address: payer_address() },
      False,
    ),
  )
}

test create_payee_address_at_stream_script_fails() fail {
  run_create(
    create_tx(
      StreamDatum { ..ada_stream(), payee_address: stream_address() },
      False,
    ),
  )
}

test create_payee_address_with_own_stake_key_succeeds() {
  // Only the payment credential is bound; any stake key is fine.
  run_create(
    create_tx(
      StreamDatum {
        ..ada_stream(),
        payee_address: payee_address() |> with_delegation_key(payer_stake),
      },
      False,
    ),
  )
}

test create_script_payee_succeeds() {
  run_create(
    create_tx(StreamDatum { ..ada_stream(), payee: Script(auth_script) }, False),
  )
}

// ------------------------------------- 13. malformed addresses (P1) ----

test create_with_short_payer_address_hash_fails() fail {
  run_create(
    create_tx(
      StreamDatum {
        ..ada_stream(),
        payer_address: from_verification_key(#"0101"),
      },
      False,
    ),
  )
}

test create_with_long_payee_stake_hash_fails() fail {
  run_create(
    create_tx(
      StreamDatum {
        ..ada_stream(),
        payee_address: payee_address()
          |> with_delegation_key(
              #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a",
            ),
      },
      False,
    ),
  )
}

test create_with_pointer_stake_credential_fails() fail {
  let pointer = Pointer {
    slot_number: 1,
    transaction_index: 2,
    certificate_index: 3,
  }
  run_create(
    create_tx(
      StreamDatum {
        ..ada_stream(),
        payer_address: Address {
          ..payer_address(),
          stake_credential: Some(pointer),
        },
      },
      False,
    ),
  )
}

test create_with_malformed_fee_address_fails() fail {
  // Settings and datum agree on a fee address with a 2-byte key hash.
  let bad = from_verification_key(#"0f0f")
  let current: Data = ProtocolSettings {
    params: StreamSettings {
      pause_protocol: False,
      fee_bps: 50,
      fee_address: bad,
    },
  }
  let settings = Input {
    ..settings_input(False, 50),
    output: Output {
      ..settings_input(False, 50).output,
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
    },
  }
  run_create(
    Transaction {
      ..create_tx(StreamDatum { ..ada_stream(), fee_address: bad }, False),
      reference_inputs: [settings],
    },
  )
}

test create_with_short_script_address_hash_fails() fail {
  // A script payee receiving at a script address whose hash is 2 bytes.
  run_create(
    create_tx(
      StreamDatum {
        ..ada_stream(),
        payee: Script(auth_script),
        payee_address: from_script(#"2222"),
      },
      False,
    ),
  )
}
