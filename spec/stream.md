# Drip stream protocol

Per-second payment streams. A **payer** locks `total` of one asset (ADA or one native token) for a **payee** over
`[start, end]` (POSIX ms). The payee withdraws what has accrued at any time. The payer can cancel: in one transaction the
payee is paid everything earned so far and the payer takes the rest. A protocol fee (basis points) and a pause switch
live in a contracts-library **Settings** UTxO.

Code: `on-chain/validators/stream.ak` (thin wrapper), `on-chain/lib/drip/stream.ak` (logic),
`on-chain/lib/drip/types.ak`, `on-chain/lib/protocol_settings.ak`. Off-chain: `off-chain/src/stream.ts`.

## Actors

| Actor | Credential | Powers |
|---|---|---|
| Payer | `payer: Credential` (key, or script via withdraw-0) | Create (anyone can create and fund), Cancel |
| Payee | `payee: Credential` | Withdraw |
| Admin | the Settings instance's `propose_auth` / `apply_auth` | change `pause_protocol`, `fee_bps`, `fee_address` (propose, then apply after `apply_delay`) |

## Assets

- **Stream NFT**: policy = the `stream` script hash; name = `stream_id = blake2b_256(cbor(seed))` where `seed` is an
  output reference spent by the Create transaction. One per stream, quantity 1, never leaves the stream script.
- **Settings NFT**: the library's, identified by the validator parameters `settings_policy`, `settings_token_name`.

## Validator `stream(settings_policy, settings_token_name)` (mint + spend, one hash)

### Datum `StreamDatum`

| Field | Rule (checked on Create; fixed afterwards except `withdrawn`) |
|---|---|
| `payer`, `payee` | `Credential` |
| `payer_address` | gets the deposit back when the last unit is withdrawn |
| `payee_address` | gets the payee's share on Cancel; when `payee` is a key, its payment credential must be that key |
| all three addresses | 28-byte payment hash, and 28-byte stake hash when present; pointer stake credentials refused |
| `asset_policy`, `asset_name` | `("", "")` = ADA; a token's policy must not be the stream policy |
| `total` | `> 0` |
| `start`, `end` | `start < end` |
| `withdrawn` | `0` on Create; `0 <= withdrawn <= total` |
| `deposit` | lovelace `>= 0` owned by the payer |
| `fee_bps`, `fee_address` | equal to Settings at Create; `0 <= fee_bps <= 100` |

**Fee model.** `fee_of(x) = floor(x * fee_bps / 10000)` is always taken on the **cumulative** amount paid out, so
splitting a withdrawal into small pieces cannot round the fee away. The fee is not paid out per withdrawal: it stays in
the stream UTxO and is paid once, tagged, when the stream closes (final withdraw or cancel). So a partial withdraw has
no fee output and costs the payee no extra min-ADA.

**Value invariant** of a live stream UTxO: exactly the NFT, `total - withdrawn + fee_of(withdrawn)` of the asset (the
unpaid rest plus the fee held so far) and `deposit` lovelace. Nothing else, no reference script, inline datum.

### Mint redeemer

- `Create { seed }`: Settings `pause_protocol == False`; `seed` spent; own-policy mint is exactly `{stream_id(seed): 1}`;
  the one output holding it has payment credential `Script(own)` (any stake credential), a well-formed inline datum with
  fee terms equal to Settings, and the exact value.
- `Burn`: every own-policy mint entry is `-1`. Each spent stream checks its own NFT is among them.

### Spend redeemer (the spent UTxO must hold exactly one own-policy token: its `stream_id`)

- `Withdraw { amount }`: payee authorized; `now` = finite **lower** bound of the validity range;
  `0 < amount` and `withdrawn + amount <= earned(now)`. The payee takes `amount - (fee_of(withdrawn + amount) -
  fee_of(withdrawn))`. If not fully paid: exactly one output holds the NFT, at the **same full address** as the input,
  with datum identical except `withdrawn += amount`, and the exact value (so the fee on `amount` stays inside). If fully
  paid: the NFT is burned, `fee_of(total)` goes to `fee_address` and `deposit` lovelace to `payer_address`, both tagged.
- `Cancel`: payer authorized; `now` = finite **upper** bound; `due = max(0, earned(now) - withdrawn)`;
  `fee = fee_of(withdrawn + due)` (held part plus the fee on `due`) to `fee_address`;
  `due - (fee - fee_of(withdrawn))` to `payee_address`; both tagged; NFT burned (`cancel_split` in `stream.ak`). The rest
  (`total - withdrawn - due`) and the deposit go wherever the payer's transaction sends them.

`earned(now) = vested_quantity(total, start, end, now)` from `contracts_library/vesting/linear` (floored, never above
`total`, non-decreasing in `now`). **Tagged** = an output at that exact address whose inline datum is the bytes
`stream_id`; requirements to the same address are summed before comparing.

Withdraw and Cancel never read Settings: they work while paused and even if the Settings UTxO is closed.

## Transactions

| Action | Inputs | Mint | Outputs | Validity | Signers / withdrawals |
|---|---|---|---|---|---|
| Create | seed (payer key UTxO) + payer funds | `+1 stream_id` | stream UTxO | any | none required |
| Withdraw (partial) | stream UTxO | none | continuing stream UTxO (fee held inside) | `[now, +inf)` | payee |
| Withdraw (final) | stream UTxO | `-1 stream_id` | deposit refund, fee payout | `[now, +inf)` | payee |
| Cancel | stream UTxO | `-1 stream_id` | payee payout, fee payout, payer change | `(-inf, now)` | payer |

Settings reference input: Create only. Several streams can be withdrawn or cancelled in one transaction.

## Security model

| # | Threat | Defense | Tests (`on-chain/lib/drip/stream.test.ak`) |
|---|---|---|---|
| 1 | Accrual math over-releases or goes backwards | library `vested_quantity`, fuzzed | `prop_earned_never_exceeds_total`, `prop_earned_never_decreases`, `vectors_earned` |
| 2 | Payee takes more than earned, or claims the future | lower bound must be finite; `withdrawn + amount <= earned` | `withdraw_above_earned_fails`, `withdraw_above_earned_minus_withdrawn_fails`, `withdraw_before_start_fails`, `withdraw_infinite_lower_bound_fails`, `withdraw_zero_amount_fails`, `withdraw_negative_amount_fails`, `prop_withdraw_rounding_never_over_releases` |
| 3 | Payer underpays the payee on Cancel | upper bound must be finite; payout `>= due - fee on due` at the upper bound | `cancel_charging_payee_the_held_fee_again_fails`, `cancel_underpaying_payee_fails`, `cancel_paying_payee_at_earlier_time_fails`, `cancel_infinite_upper_bound_fails`, `cancel_payout_to_other_address_fails`, `prop_cancel_payee_gets_at_least_earned` |
| 4 | Double satisfaction (one payout counted for two streams) | payouts tagged with `stream_id`; same-address requirements summed | `double_satisfaction_one_payout_for_two_streams_fails`, `double_satisfaction_untagged_payout_fails`, `payee_as_fee_address_needs_both_amounts`, `two_streams_cancelled_with_own_payouts_succeeds` |
| 5 | Datum tampering on the continuing output | datum must equal the input's with only `withdrawn` updated | `tamper_rate_total_fails`, `tamper_start_fails`, `tamper_end_fails`, `tamper_payee_fails`, `tamper_payee_address_fails`, `tamper_payer_fails`, `tamper_payer_address_fails`, `tamper_asset_fails`, `tamper_deposit_fails`, `tamper_fee_fails`, `tamper_fee_address_fails`, `tamper_withdrawn_under_count_fails`, `continuing_output_datum_hash_fails`, `continuing_output_reference_script_fails` |
| 6 | Continuing output moved (other stake credential, other script, a key) | full address equality | `continuing_output_other_stake_credential_fails`, `continuing_output_no_stake_credential_fails`, `continuing_output_to_payee_key_fails` |
| 7 | NFT forging / fake streams | one-shot seed, exact mint, output at own script with a valid datum | `create_without_seed_fails`, `create_minting_two_fails`, `create_minting_extra_name_fails`, `create_with_wrong_name_fails`, `create_to_foreign_address_fails`, `create_to_other_script_fails`, `create_with_*_fails` (datum rules), `burn_redeemer_*_fails`, `spend_without_stream_nft_fails`, `spend_without_datum_fails` |
| 8 | Token dust / foreign tokens on a stream UTxO | exact value equality | `create_with_foreign_token_fails`, `continuing_output_with_foreign_token_fails`, `continuing_output_with_extra_ada_fails`, `token_stream_continuing_output_short_fails`, `create_underfunded_fails` |
| 9 | Fee bypass / admin raising the fee | fee held in the stream value, paid once and tagged when it closes; cap 100 bps; fee terms fixed at Create | `withdraw_taking_the_held_fee_fails`, `final_withdraw_fee_missing_fails`, `final_withdraw_fee_only_on_last_amount_fails`, `final_withdraw_fee_short_by_one_fails`, `final_withdraw_fee_to_wrong_address_fails`, `final_withdraw_fee_untagged_fails`, `final_withdraw_fee_tagged_for_other_stream_fails`, `token_final_withdraw_fee_paid_in_ada_fails`, `cancel_fee_missing_fails`, `cancel_fee_without_held_part_fails`, `create_with_negative_fee_fails`, `create_fee_above_cap_fails`, `create_fee_below_settings_fails`, `create_fee_address_not_settings_fails`, `create_without_settings_reference_fails` |
| 10 | Pause traps earned money | pause gates Create only | `create_while_paused_fails`, `withdraw_while_paused_succeeds`, `cancel_while_paused_succeeds` |
| 11 | Script payer / payee authorization | library `is_authorized` (withdraw-0) | `script_payer_cancel_with_withdraw_zero_succeeds`, `script_payer_cancel_without_withdrawal_fails`, `script_payee_withdraw_with_withdraw_zero_succeeds`, `withdraw_without_payee_signature_fails`, `cancel_without_payer_signature_fails`, `payee_cannot_cancel_fails`; smart-wallet payer (`validators/treasury.ak`): `treasury_two_of_three_members_authorize`, `treasury_one_member_fails`, `treasury_one_member_twice_fails`, `treasury_outsiders_fail`, `treasury_without_wallet_settings_fails`, `treasury_publish_accepts_registration_only` |
| 12 | Payer routes the payee's cancel share to itself (key payee, foreign `payee_address`) | key payee's `payee_address` payment credential must be that key | `create_payee_address_not_payee_key_fails`, `create_payee_address_at_stream_script_fails`, controls `create_payee_address_with_own_stake_key_succeeds`, `create_script_payee_succeeds` |
| 13 | Malformed addresses (wrong hash length, pointer stake) lock payouts | 28-byte payment and stake hashes on Create, pointers refused | `create_with_short_payer_address_hash_fails`, `create_with_long_payee_stake_hash_fails`, `create_with_pointer_stake_credential_fails`, `create_with_malformed_fee_address_fails` |
| 14 | Payee dodges the fee by splitting withdrawals under the rounding floor | fee always on the cumulative amount | `split_withdrawals_cannot_dodge_the_fee`, `vectors_stream_value`, `vectors_cancel_split` |

Every attack test mutates exactly one thing of a transaction that a positive-control test shows valid.

**Mutation run (12 Dec, after the review fixes).** Each of 43 validator conditions was disabled in turn (replaced by
`True`, or the fee formula weakened) and `aiken check` was run. 39 are caught by at least one named test, including the
burn check of the final withdraw (caught by `final_withdraw_without_burn_keeping_nft_fails`, which before the review
passed for the wrong reason) and the 28-byte script-hash check (caught by `create_with_short_script_address_hash_fails`).
The other 4 cannot fail, so no test can catch them; they are kept as defense in depth:
- `minted_name == id` in Create: the stream output is found by `stream_id(seed)`, so a differently named mint cannot
  satisfy Create anyway.
- `withdrawn >= 0` and `withdrawn <= total` in `datum_well_formed`: Create also requires `withdrawn == 0` and
  `total > 0`, and later datums are checked against the input's, not against these rules.
- `burned != []` in Burn: the mint handler runs only when the transaction mints or burns under this policy.

One more condition is caught but cannot fail in Create: the inline-datum equality of `is_stream_output` compares the
Create output's datum with itself; on Withdraw it compares with the expected next datum, and the tamper tests catch it.

## Smart-wallet payer: `treasury_auth(wallet_settings_policy, wallet_settings_token_name)`

A withdraw-0 script that approves when the library's `smart_wallet/checks.signed_m_of_n` holds for the smart wallet's
Settings UTxO (reference input): at least `threshold` distinct `members` sign. Its publish handler accepts only
registration (`withdraw_zero.accept_registration`). A stream with `payer = Script(treasury_auth hash)` is then cancelled
by the same M-of-N that guards the wallet. Funding goes through a wallet `Spend` (members sign, the wallet's spender
scripts run, so spending limits hold). The Cancel refund is not wallet money yet: it goes wherever the M-of-N cancel
transaction sends it. Returning it through a wallet `Deposit` is a convention of the builder, not enforced, so the
wallet's recipient allow-lists do not apply to it (its spending limits still bound what can be streamed out).

## Design decisions

- **Fee terms are copied into the datum at Create** (a refinement of the first design, which read Settings on every
  withdraw). An admin can never change the fee of a live stream, and closing the Settings UTxO can never freeze one:
  Withdraw and Cancel need no reference input at all.
- **Payee clock = lower bound, payer clock = upper bound**: neither side can move time in its own favour. The payer pays
  for the time its Cancel transaction may take to land.
- **Found by NFT, never by position**: no output indices in redeemers.
- **Library composability rules** (contracts-library ARCHITECTURE §1.1): the validator asserts only about its own
  UTxOs, authorization, the validity range and outputs tagged for this stream; never about transaction size or
  unrelated UTxOs. So a stream action composes with smart wallet, Settings or other parts in one transaction.

## Known limitations

- The fee is paid once per stream, when it closes. If that payout is below min-ADA (about 1.1 ADA), the builder raises
  it to min-ADA, paid by whoever closes the stream (payee on the final withdraw, payer on cancel). The same holds for a
  deposit refund below min-ADA.
- `payee_address` must be a key address: a cancel pays the payee with an inline datum, and a script address (for example
  a smart wallet, which only spends UTxOs holding its NFT) could lock it. The off-chain builders and the CLI refuse a
  script `payee_address`; the validator does not. A script `payee` (withdraw-0 credential) with a key address is fine.
- A script `payee`'s `payee_address` cannot be bound on-chain: the only address the script owns is one whose payment
  credential is that script, and a withdraw-0 script cannot spend from it, so funds sent there would be locked. The
  payer chooses the key address, so a script payee must check `payee_address` before relying on a stream; the
  frontend shows a warning for streams with a script payee.
- A payee can make a pending cancel fail by withdrawing first (the cancel spends a UTxO that is gone); the payer
  rebuilds it against the new UTxO. Nothing is lost.
- Very large `start`/`end` values only delay the payer's own funds; nothing else depends on them.
- A smart-wallet payer's `payer_address` should be a plain address: an NFT-less output at the wallet address would be
  locked (the wallet only spends UTxOs that carry its NFT). The Cancel refund can go back into the wallet with a
  wallet `Deposit` in the same transaction.
- UTxOs sent to the stream address without a stream NFT cannot be spent.
