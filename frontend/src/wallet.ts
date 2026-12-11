// CIP-30 browser wallets (Lace, Eternl, ...). Mesh 2's TxBuilder takes the
// CIP-30 api object itself as payer, signer and submitter, so this hook only
// discovers, enables and describes the wallet.
import { useCallback, useEffect, useState } from "react";
import { Address, deserializeValue } from "@meshsdk/core-cst";
import { NETWORK_ID } from "./drip";

export type Cip30Api = {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
  getUtxos(): Promise<string[] | null>;
  getBalance(): Promise<string>;
  getCollateral?(): Promise<string[] | null>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
};

type Injected = { name: string; icon: string; enable(): Promise<Cip30Api>; isEnabled(): Promise<boolean> };

// Mesh declares its own global type for window.cardano; read it as CIP-30 says it is.
const injected = (): Record<string, Injected | undefined> =>
  (window as unknown as { cardano?: Record<string, Injected | undefined> }).cardano ?? {};

export type WalletInfo = { key: string; name: string; icon: string };

/** Installed CIP-30 wallets. Some extensions inject the same object twice. */
export function installedWallets(): WalletInfo[] {
  const seen = new Set<Injected>();
  return Object.entries(injected()).flatMap(([key, w]) => {
    if (!w || typeof w.enable !== "function" || !w.name || seen.has(w)) return [];
    seen.add(w);
    return [{ key, name: w.name, icon: w.icon }];
  });
}

export type Connected = {
  key: string;
  name: string;
  icon: string;
  api: Cip30Api;
  /** bech32 change address. */
  address: string;
  /** Payment credential of the change address: what stream datums name. */
  credential: { kind: "key" | "script"; hash: string };
  lovelace: bigint | null;
};

const STORAGE_KEY = "drip.wallet";

async function describe(key: string, w: Injected, api: Cip30Api): Promise<Connected> {
  const networkId = await api.getNetworkId();
  if (networkId !== NETWORK_ID) {
    throw new Error(`${w.name} is on mainnet. Switch it to the Preprod test network, then connect again.`);
  }
  const address = Address.fromString(await api.getChangeAddress())!;
  const payment = address.getProps().paymentPart!;
  let lovelace: bigint | null = null;
  try {
    lovelace = deserializeValue(await api.getBalance()).coin();
  } catch {
    // The balance is display-only; a wallet that cannot report it still works.
  }
  return {
    key,
    name: w.name,
    icon: w.icon,
    api,
    address: address.toBech32(),
    credential: { kind: payment.type === 0 ? "key" : "script", hash: payment.hash },
    lovelace,
  };
}

export function useWallet() {
  const [wallet, setWallet] = useState<Connected | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async (key: string, silent = false, retry = 0) => {
    const w = injected()[key];
    if (!w) return;
    setConnecting(true);
    setError(null);
    try {
      // Silent reconnect calls enable() directly: Lace answers isEnabled() false even for a trusted site.
      const info = await describe(key, w, await w.enable());
      setWallet(info);
      localStorage.setItem(STORAGE_KEY, key);
    } catch (e) {
      if (!silent) setError(walletErrorText(e));
      else if (refused(e)) localStorage.removeItem(STORAGE_KEY); // revoked: do not prompt on every load
      else if (retry < 1) setTimeout(() => connect(key, true, retry + 1), 3000); // extension still waking up
    } finally {
      setConnecting(false);
    }
  }, []);

  const disconnect = useCallback(() => {
    localStorage.removeItem(STORAGE_KEY);
    setWallet(null);
  }, []);

  const refresh = useCallback(async () => {
    if (!wallet) return;
    const w = injected()[wallet.key];
    if (w) setWallet(await describe(wallet.key, w, wallet.api).catch(() => wallet));
  }, [wallet]);

  // Reconnect without a prompt when the wallet already trusts this site.
  useEffect(() => {
    const key = localStorage.getItem(STORAGE_KEY);
    // Extensions inject window.cardano shortly after load.
    if (key) setTimeout(() => connect(key, true), 300);
  }, [connect]);

  return { wallet, connecting, error, connect, disconnect, refresh };
}

/** CIP-30 errors are plain objects ({ code, info }), not Error instances. */
/** The wallet (or its user) said no, as opposed to a transient failure. */
export function refused(e: unknown): boolean {
  const { code, info, message } = (e ?? {}) as { code?: number; info?: string; message?: string };
  return code === -3 || /refus|declin|reject/i.test(info ?? message ?? "");
}

export function walletErrorText(e: unknown): string {
  if (e && typeof e === "object") {
    const { info, message } = e as { info?: string; message?: string };
    if (/was shutdown|can no longer be used/i.test(info ?? message ?? "")) {
      return "The wallet extension restarted in the background and lost this page. Reload the page, then connect again.";
    }
    if (refused(e)) {
      return "The wallet refused the request. Approve it in the wallet window to continue.";
    }
    if (info) return info;
    if (message) return message;
  }
  return String(e);
}
