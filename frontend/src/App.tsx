import { useCallback, useEffect, useState } from "react";
import type { BuiltTx } from "@meshsdk/core";
import { DEPLOYMENT, listStreams, readSettings, type SettingsView, type Stream } from "./drip";
import { DEMO, DEMO_ME, demoStreams } from "./demo";
import { useWallet, type Connected } from "./wallet";
import { txErrorText } from "./errors";
import { Header } from "./Header";
import { Streams } from "./Streams";
import { CreateStream } from "./CreateStream";
import { Protocol } from "./Protocol";
import { Toasts, type TxEvent } from "./Toasts";

export type Route = "streams" | "new" | "protocol";
const routeOf = (hash: string): Route => (hash === "#/new" ? "new" : hash === "#/protocol" ? "protocol" : "streams");

/** The local clock, re-read every `ms`: drives the live counters. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Build, sign, submit and confirm one transaction; true once it is in a block. */
export type RunTx = (label: string, build: (wallet: Connected) => Promise<BuiltTx>) => Promise<boolean>;

const REFRESH_MS = 30_000;

export default function App() {
  const [route, setRoute] = useState<Route>(routeOf(location.hash));
  const { wallet, connecting, error: walletError, connect, disconnect, refresh } = useWallet();
  const [streams, setStreams] = useState<Stream[]>(() => (DEMO ? demoStreams(Date.now()) : []));
  const [loading, setLoading] = useState(!DEMO && DEPLOYMENT !== null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [events, setEvents] = useState<TxEvent[]>([]);

  useEffect(() => {
    const onHash = () => {
      setRoute(routeOf(location.hash));
      document.getElementById("main")?.focus({ preventScroll: true });
      scrollTo(0, 0);
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  const reload = useCallback(async () => {
    if (DEMO || !DEPLOYMENT) return;
    try {
      const [s, cfg] = await Promise.all([listStreams(), readSettings()]);
      setStreams(s);
      setSettings(cfg);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    reload();
    const id = setInterval(reload, REFRESH_MS);
    return () => clearInterval(id);
  }, [reload]);

  const patch = (id: number, change: Partial<TxEvent>) =>
    setEvents((list) => list.map((e) => (e.id === id ? { ...e, ...change } : e)));

  const runTx: RunTx = async (label, build) => {
    if (!wallet) return false;
    const id = Date.now();
    setEvents((list) => [{ id, label, status: "building" }, ...list]);
    try {
      const built = await build(wallet);
      patch(id, { status: "signing" });
      await built.sign({ signers: [wallet.api] });
      patch(id, { status: "submitting" });
      await built.submit({ submitter: wallet.api });
      patch(id, { status: "confirming", hash: built.txHash });
      try {
        await built.awaitInclusion({ timeoutMs: 240_000 });
        patch(id, { status: "confirmed" });
      } catch {
        // Sent, just not seen yet: the explorer link tells the rest.
        patch(id, { status: "sent" });
      }
      await Promise.all([reload(), refresh()]);
      return true;
    } catch (e) {
      console.error(e);
      patch(id, { status: "failed", error: txErrorText(e) });
      return false;
    }
  };

  const me = wallet?.credential.hash ?? (DEMO ? DEMO_ME.hash : null);
  const canAct = Boolean(wallet) && !DEMO && DEPLOYMENT !== null;

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Header
        route={route}
        wallet={wallet}
        connecting={connecting}
        walletError={walletError}
        onConnect={connect}
        onDisconnect={disconnect}
      />
      {DEMO && (
        <div className="banner banner-demo" role="note">
          <strong>Demo data.</strong> These streams are samples generated in your browser; transactions are disabled.{" "}
          <a href={location.pathname}>Leave demo</a>
        </div>
      )}
      {!DEMO && DEPLOYMENT === null && (
        <div className="banner" role="note">
          <strong>Not deployed yet.</strong> The Drip validator is not on Preprod yet, so there is nothing to read.{" "}
          <a href="?demo">Explore with demo data</a>
        </div>
      )}
      <main id="main" tabIndex={-1}>
        {route === "streams" && (
          <Streams
            streams={streams}
            me={me}
            loading={loading}
            error={loadError}
            canAct={canAct}
            connected={Boolean(wallet) || DEMO}
            runTx={runTx}
          />
        )}
        {route === "new" && (
          <CreateStream wallet={wallet} canAct={canAct} settings={settings} runTx={runTx} />
        )}
        {route === "protocol" && <Protocol settings={settings} wallet={wallet} canAct={canAct} runTx={runTx} />}
      </main>
      <footer className="footer">
        <span>Drip · per-second payment streams on Cardano · Preprod testnet</span>
        <span>
          <a href="https://github.com/VladimirRadev/drip">Source on GitHub</a> · Data from{" "}
          <a href="https://preprod.koios.rest">Koios</a> · Built with Aiken, MeshJS and the IOG contracts-library
        </span>
      </footer>
      <Toasts events={events} onDismiss={(id) => setEvents((l) => l.filter((e) => e.id !== id))} />
    </>
  );
}
