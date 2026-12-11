// One readable sentence for any failure of a transaction round trip:
// Mesh's TxError codes, CIP-30 wallet errors ({ code, info }) and plain Errors.

const MESSAGES: Record<string, string> = {
  SIGN_DECLINED: "You declined the signature in your wallet. Nothing was sent.",
  SIGNER_FAILED: "The wallet could not sign. Unlock it, check it is on Preprod with the same account, and try again.",
  INSUFFICIENT_FUNDS: "Your wallet does not hold enough test ADA for this amount plus the network fee and the UTxO deposit.",
  INSUFFICIENT_COLLATERAL: "Your wallet needs a pure-ADA UTxO of at least 5 ADA as collateral for the script. Set collateral in the wallet settings.",
  NETWORK_MISMATCH: "Your wallet is on another network. Switch it to Preprod.",
  OUTPUT_BELOW_MIN_COIN: "An output would hold less ADA than the ledger minimum. Use a larger amount.",
  PROVIDER_FAILED: "Koios (the preprod indexer) did not answer. Wait a moment and try again.",
  UTXO_NOT_FOUND: "The stream changed on chain since the page loaded (someone withdrew or cancelled). Refresh and try again.",
  REJECTED: "The ledger rejected the transaction.",
  SUBMIT_FAILED: "Submission failed with an unknown outcome. Check the explorer before trying again.",
  NOT_YET_VALID: "The transaction is not valid yet: the chain clock is behind. Try again in a minute.",
  EXPIRED: "The transaction expired before it reached a block. Try again.",
  WALLET_FAILED: "The wallet failed while the transaction was being built. Unlock it and try again.",
};

export function txErrorText(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as { code?: unknown; message?: string; info?: string; cause?: unknown };
    if (/was shutdown|can no longer be used/i.test(err.message ?? err.info ?? "")) {
      return "The wallet extension restarted in the background and lost this page. Reload the page, then try again.";
    }
    if (err.code === "EVALUATION_FAILED") {
      return `The Drip validator rejected this transaction (script evaluation failed). ${firstLine(err.message)}`;
    }
    if (typeof err.code === "string" && MESSAGES[err.code]) {
      const cause = err.cause ? ` ${detail(err.cause)}` : "";
      return MESSAGES[err.code] + cause;
    }
    // CIP-30 TxSignError: code 2 = user declined.
    if (err.code === 2 && typeof err.info === "string") return MESSAGES.SIGN_DECLINED;
    if (typeof err.info === "string") return err.info;
    if (err.message) return firstLine(err.message);
  }
  return String(e);
}

function detail(cause: unknown): string {
  const c = cause as { info?: string; message?: string };
  return firstLine(c?.info ?? c?.message ?? "");
}

const firstLine = (s = "") => s.split("\n")[0].slice(0, 300);
