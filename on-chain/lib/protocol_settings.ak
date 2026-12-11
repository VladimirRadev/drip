use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package (`settingsTypedScript`), which the
// off-chain component uses to launch and update it (`just -f off-chain/Justfile
// settings-init | pause | unpause | set-fee`).

/// The value stored in the Settings datum's `current` field. The library's
/// `settings_typed` validator only admits `Constr(0, [_])`, so the three Drip
/// settings are wrapped in one field, as the template recommends.
pub type ProtocolSettings {
  params: StreamSettings,
}

/// Protocol-wide Drip settings, changed only through the library's two-step
/// propose -> apply (with `apply_delay`).
pub type StreamSettings {
  /// While `True`, no new stream can be created. Withdraw and Cancel never read
  /// it: earned money can always leave.
  pause_protocol: Bool,
  /// Protocol fee in basis points, charged on each payout to the payee. Copied
  /// into every new stream's datum, so a later change never touches a live
  /// stream. Capped on-chain at `drip/types.max_fee_bps`.
  fee_bps: Int,
  /// Where the fee goes. Copied into every new stream's datum, like `fee_bps`.
  fee_address: Address,
}

/// Read the settings from the reference input that holds the settings NFT.
/// Fails if it is missing or malformed. `settings_policy` and
/// `settings_token_name` must come from validator parameters, never from a
/// datum or redeemer (see `get_settings_datum`'s CAUTION).
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> StreamSettings {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params }: ProtocolSettings = datum.current
  params
}
