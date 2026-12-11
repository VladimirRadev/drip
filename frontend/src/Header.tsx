import { useRef, useState } from "react";
import type { Route } from "./App";
import { addressUrl, formatAda, shortAddress } from "./format";
import { installedWallets, type Connected } from "./wallet";

export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id="drip-g" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#5eead4" />
          <stop offset="1" stopColor="#3b82f6" />
        </linearGradient>
      </defs>
      <path d="M16 2C16 2 6 13.5 6 20a10 10 0 0 0 20 0C26 13.5 16 2 16 2Z" fill="url(#drip-g)" />
      <path d="M11.5 20.5a4.5 4.5 0 0 0 4.5 4.5" stroke="#0b1020" strokeWidth="2" strokeLinecap="round" fill="none" opacity=".55" />
    </svg>
  );
}

const NAV: [Route, string][] = [
  ["streams", "Streams"],
  ["new", "New stream"],
  ["protocol", "Protocol"],
];

type Props = {
  route: Route;
  wallet: Connected | null;
  connecting: boolean;
  walletError: string | null;
  onConnect: (key: string) => void;
  onDisconnect: () => void;
};

export function Header({ route, wallet, connecting, walletError, onConnect, onDisconnect }: Props) {
  return (
    <header className="header">
      <a className="brand" href="#/streams" aria-label="Drip home">
        <Logo />
        <span>drip</span>
      </a>
      <nav aria-label="Main">
        {NAV.map(([r, label]) => (
          <a key={r} href={`#/${r}`} aria-current={route === r ? "page" : undefined}>
            {label}
          </a>
        ))}
      </nav>
      <div className="header-end">
        <span className="pill" title="Cardano Preprod test network">
          <span className="dot" aria-hidden="true" /> Preprod
        </span>
        {wallet ? (
          <WalletMenu wallet={wallet} onDisconnect={onDisconnect} />
        ) : (
          <ConnectMenu connecting={connecting} onConnect={onConnect} />
        )}
      </div>
      {walletError && (
        <p className="header-error" role="alert">
          {walletError}
        </p>
      )}
    </header>
  );
}

function ConnectMenu({ connecting, onConnect }: { connecting: boolean; onConnect: (key: string) => void }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [wallets, setWallets] = useState(installedWallets);
  return (
    <details className="menu" ref={ref} onToggle={() => setWallets(installedWallets())}>
      <summary className="btn btn-primary" aria-busy={connecting}>
        {connecting ? "Connecting…" : "Connect wallet"}
      </summary>
      <div className="menu-panel">
        {wallets.length === 0 ? (
          <p className="muted">
            No Cardano wallet found in this browser. Install <a href="https://www.lace.io">Lace</a> or another CIP-30
            wallet, switch it to Preprod, then reload.
          </p>
        ) : (
          <ul role="list">
            {wallets.map((w) => (
              <li key={w.key}>
                <button
                  className="wallet-option"
                  onClick={() => {
                    ref.current?.removeAttribute("open");
                    onConnect(w.key);
                  }}
                >
                  {w.icon && <img src={w.icon} alt="" width={22} height={22} />}
                  {w.name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function WalletMenu({ wallet, onDisconnect }: { wallet: Connected; onDisconnect: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <details className="menu">
      <summary className="btn btn-wallet">
        {wallet.icon && <img src={wallet.icon} alt="" width={20} height={20} />}
        <span className="mono">{shortAddress(wallet.address, 10, 4)}</span>
        {wallet.lovelace !== null && <span className="muted">{formatAda(wallet.lovelace, 2)} ₳</span>}
      </summary>
      <div className="menu-panel">
        <p className="muted small">Connected with {wallet.name}</p>
        <p className="mono break small">{wallet.address}</p>
        <div className="row">
          <button
            className="btn btn-ghost btn-sm"
            onClick={async () => {
              await navigator.clipboard.writeText(wallet.address);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
          <a className="btn btn-ghost btn-sm" href={addressUrl(wallet.address)} target="_blank" rel="noreferrer">
            Explorer ↗
          </a>
          <button className="btn btn-ghost btn-sm" onClick={onDisconnect}>
            Disconnect
          </button>
        </div>
      </div>
    </details>
  );
}
