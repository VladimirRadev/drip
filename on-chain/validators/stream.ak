//// The Drip `stream` multivalidator: the stream NFT policy (mint) and the
//// stream UTxO lock (spend) share one script hash. A thin wrapper over
//// `drip/stream`; see `spec/stream.md`.

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use drip/stream as logic
use drip/types.{MintRedeemer, SpendRedeemer, StreamDatum}

/// `settings_policy` / `settings_token_name` name the contracts-library
/// Settings instance (pause flag, fee terms). They are parameters, never datum
/// or redeemer fields, as `get_settings_datum` requires.
validator stream(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: MintRedeemer, own_policy: PolicyId, tx: Transaction) {
    logic.validate_mint(
      settings_policy,
      settings_token_name,
      redeemer,
      own_policy,
      tx,
    )
  }

  spend(
    datum: Option<StreamDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    logic.validate_spend(datum, redeemer, own_ref, tx)
  }

  else(_) {
    fail
  }
}
