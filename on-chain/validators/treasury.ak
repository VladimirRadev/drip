//// `treasury_auth`: a withdraw-0 authorizer that lets a ContractsLibrary smart
//// wallet's members act as one stream payer. It approves when at least
//// `threshold` of the wallet's `members` sign, read from the wallet's own
//// Settings UTxO with the library's `smart_wallet/checks.signed_m_of_n`, so a
//// membership change made through Settings propose -> apply applies here too.
////
//// A stream whose `payer` is `Script(<this hash>)` is cancelled by the same
//// M-of-N that guards the wallet. Funding a stream is a wallet `Spend`, so the
//// wallet's spending limits bound what can be streamed out. The Cancel refund
//// goes wherever the M-of-N cancel transaction sends it: the wallet's
//// recipient allow lists do not apply to it (see spec/stream.md).

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential, Script, from_script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/types.{WalletConfig} as wallet_types
use contracts_library/withdraw_zero

validator treasury_auth(
  wallet_settings_policy: PolicyId,
  wallet_settings_token_name: AssetName,
) {
  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    checks.signed_m_of_n(tx, wallet_settings_policy, wallet_settings_token_name)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

// --------------------------------------------------------------- tests ----

const settings_policy =
  #"55555555555555555555555555555555555555555555555555555555"

const settings_name = "settings"

const self_hash = #"66666666666666666666666666666666666666666666666666666666"

const m1: VerificationKeyHash =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const m2: VerificationKeyHash =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const m3: VerificationKeyHash =
  #"a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3"

const outsider: VerificationKeyHash =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

fn wallet_settings() -> Input {
  let current: Data = WalletConfig { members: [m1, m2, m3], threshold: 2 }
  Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn authorize(signers: List<VerificationKeyHash>, with_settings: Bool) -> Bool {
  let tx = Transaction {
    ..placeholder,
    extra_signatories: signers,
    reference_inputs: if with_settings {
      [wallet_settings()]
    } else {
      []
    },
  }
  treasury_auth.withdraw(
    settings_policy,
    settings_name,
    "",
    Script(self_hash),
    tx,
  )
}

test treasury_two_of_three_members_authorize() {
  authorize([m1, m3], True)
}

test treasury_all_members_authorize() {
  authorize([m1, m2, m3], True)
}

test treasury_one_member_fails() {
  !authorize([m2], True)
}

test treasury_one_member_twice_fails() {
  !authorize([m2, m2], True)
}

test treasury_outsiders_fail() {
  !authorize([m1, outsider], True)
}

test treasury_without_wallet_settings_fails() fail {
  authorize([m1, m2], False)
}

test treasury_publish_accepts_registration_only() {
  let register = RegisterCredential {
    credential: Script(self_hash),
    deposit: Never,
  }
  let unregister = UnregisterCredential {
    credential: Script(self_hash),
    refund: Never,
  }
  treasury_auth.publish(
    settings_policy,
    settings_name,
    "",
    register,
    placeholder,
  ) && !treasury_auth.publish(
    settings_policy,
    settings_name,
    "",
    unregister,
    placeholder,
  )
}
