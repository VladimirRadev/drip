//// Drip on-chain types. See `spec/stream.md`.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// Hard cap on the protocol fee (1%), checked on-chain whatever the Settings
/// UTxO says.
pub const max_fee_bps = 100

/// The datum of a stream UTxO. Every field except `withdrawn` is fixed for the
/// stream's life.
pub type StreamDatum {
  /// Authorizes Cancel: a key (signature) or a script (withdraw-0), checked
  /// with the library's `authorization.is_authorized`.
  payer: Credential,
  /// Receives the deposit back when the payee withdraws the last unit.
  payer_address: Address,
  /// Authorizes Withdraw, like `payer`.
  payee: Credential,
  /// Receives the payee's share on Cancel (the payee does not sign it).
  payee_address: Address,
  /// The streamed asset; `("", "")` is ada.
  asset_policy: PolicyId,
  asset_name: AssetName,
  /// Total amount streamed over `[start, end]`, `> 0`.
  total: Int,
  /// POSIX milliseconds, `start < end`.
  start: Int,
  end: Int,
  /// Already paid out to the payee (fee included), `0 <= withdrawn <= total`.
  withdrawn: Int,
  /// Lovelace owned by the payer that keeps the UTxO above min-ADA, `>= 0`.
  deposit: Int,
  /// Fee terms copied from Settings at creation, so the admin can never change
  /// the fee of a live stream, and closing Settings can never freeze one.
  fee_bps: Int,
  fee_address: Address,
}

/// Redeemer of the mint handler (the stream NFT policy).
pub type MintRedeemer {
  /// Mint one stream NFT named `blake2b_256(cbor(seed))`; `seed` must be spent.
  Create { seed: OutputReference }
  /// Burn stream NFTs (each spent stream checks its own).
  Burn
}

/// Redeemer of the spend handler.
pub type SpendRedeemer {
  /// The payee takes `amount` of what has accrued.
  Withdraw { amount: Int }
  /// The payer ends the stream: the payee gets everything earned, the payer
  /// the rest.
  Cancel
}
