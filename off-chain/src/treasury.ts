import { applyParamsToScript, type PlutusScript, resolveScriptHash } from "@meshsdk/core";
import type { Credential, ScriptAuthorizer } from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator, LANGUAGE_VERSION } from "./stream.js";

// A ContractsLibrary smart wallet as a stream payer. The on-chain
// `treasury_auth` withdraw-0 script (on-chain/validators/treasury.ak) approves
// when M of the wallet's N members sign, read from the wallet's Settings UTxO.
// Use its credential as the stream's `payer`; fund the stream with the
// library's `walletSpendParts` and cancel with `cancelParts({ payerAuthorizer:
// treasuryAuthorizer(script) })` plus the members' `guard.pubKey` parts and the
// wallet Settings UTxO as a reference input. Register the script's stake
// credential once with the library's `registerWithdrawalScript(script)`.

/** `treasury_auth` applied to the wallet's Settings NFT (policy id + hex name). */
export function treasuryAuthScript(walletSettings: { policyId: string; tokenName: string }): PlutusScript {
  if (bundledBlueprint === null) throw new Error("No blueprint bundled: build on-chain first.");
  return {
    code: applyParamsToScript(findValidator(bundledBlueprint, "treasury_auth.withdraw"), [
      walletSettings.policyId,
      walletSettings.tokenName,
    ]),
    version: LANGUAGE_VERSION,
  };
}

/** The stream `payer` credential for this treasury. */
export function treasuryCredential(script: PlutusScript): Credential {
  return { kind: "script", hash: resolveScriptHash(script.code, script.version) };
}

/** How `cancelParts` invokes the treasury's withdraw-0. */
export function treasuryAuthorizer(script: PlutusScript): ScriptAuthorizer {
  return { scriptCbor: script.code, version: script.version };
}
