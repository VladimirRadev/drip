import { useState } from "react";
import { useNow, type RunTx } from "./App";
import { buildApply, buildProposePause, DEPLOYMENT, type SettingsView } from "./drip";
import { addressUrl, EXPLORER, formatDateTime, formatDuration, shortAddress, shortHash } from "./format";
import type { Connected } from "./wallet";

type Props = { settings: SettingsView | null; wallet: Connected | null; canAct: boolean; runTx: RunTx };

export function Protocol({ settings, wallet, canAct, runTx }: Props) {
  const now = useNow(1000);
  const [busy, setBusy] = useState(false);
  const isAdmin = Boolean(settings && wallet?.credential.hash === settings.authKeyHash);
  const pending = settings?.pending ?? null;
  const ready = pending !== null && now >= pending.applyAfter;

  const act = async (label: string, build: Parameters<RunTx>[1]) => {
    setBusy(true);
    await runTx(label, build);
    setBusy(false);
  };

  return (
    <div className="stack-lg">
      <section className="panel" aria-labelledby="proto-h">
        <h1 id="proto-h">Protocol</h1>
        <p className="muted">
          Drip's protocol switches live in a Settings UTxO from IOG's contracts-library. Every stream reads it; nobody can
          change it in one step.
        </p>
        {!settings ? (
          <p className="empty">
            {DEPLOYMENT ? "Reading the Settings UTxO from Preprod…" : "Settings appear here once Drip is deployed on Preprod."}
          </p>
        ) : (
          <div className="summary">
            <div>
              <span className="label">Status</span>
              <span className={`figure ${settings.paused ? "text-warn" : "text-ok"}`}>
                {settings.paused ? "Paused" : "Active"}
              </span>
              <span className="muted small">
                {settings.paused ? "New streams are blocked. Withdraw and Cancel still work." : "Streams can be created."}
              </span>
            </div>
            <div>
              <span className="label">Pending change</span>
              {pending ? (
                <>
                  <span className="figure">{pending.paused ? "Pause" : "Unpause"}</span>
                  <span className="muted small">
                    {ready
                      ? "Can be applied now."
                      : `Applicable ${formatDateTime(pending.applyAfter)} (in ${formatDuration(pending.applyAfter - now)}).`}
                  </span>
                </>
              ) : (
                <span className="figure">None</span>
              )}
            </div>
            <div>
              <span className="label">Apply delay</span>
              <span className="figure">{formatDuration(settings.applyDelay)}</span>
              <span className="muted small">Minimum wait between proposing and applying.</span>
            </div>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="gov-h">
        <h2 id="gov-h">How a change happens</h2>
        <ol className="steps">
          <li>
            <strong>Propose.</strong> The admin key writes the new value into the Settings datum as pending. Nothing changes
            yet.
          </li>
          <li>
            <strong>Wait.</strong> The contracts-library Settings validator refuses to apply it until the apply delay has
            passed: everyone can see it coming.
          </li>
          <li>
            <strong>Apply.</strong> The pending value becomes current. The stream validator also caps the fee at 1% on-chain,
            whatever Settings says, and each stream keeps the fee it was created with.
          </li>
        </ol>
        {settings && (
          <div className="stack">
            <h3>Admin actions</h3>
            {isAdmin ? (
              <div className="row">
                <button
                  className="btn btn-ghost"
                  disabled={!canAct || busy}
                  onClick={() => act(settings.paused ? "Propose unpause" : "Propose pause", (api) => buildProposePause(api, !settings.paused))}
                >
                  Propose {settings.paused ? "unpause" : "pause"}
                </button>
                <button
                  className="btn btn-primary"
                  disabled={!canAct || busy || !ready}
                  onClick={() => act("Apply pending change", (api) => buildApply(api))}
                >
                  Apply pending change
                </button>
              </div>
            ) : (
              <p className="muted">
                Only the Settings admin key ({shortHash(settings.authKeyHash)}) can propose and apply changes.{" "}
                {wallet ? "The connected wallet is not that key." : "Connect the admin wallet to act."}
              </p>
            )}
          </div>
        )}
      </section>

      {DEPLOYMENT && settings && (
        <section className="panel" aria-labelledby="ids-h">
          <h2 id="ids-h">On-chain identifiers</h2>
          <dl className="facts">
            <div>
              <dt>Stream validator (NFT policy)</dt>
              <dd>
                <a className="mono" href={`${EXPLORER}/tokenPolicy/${DEPLOYMENT.streamScriptHash}`} target="_blank" rel="noreferrer">
                  {shortHash(DEPLOYMENT.streamScriptHash)} ↗
                </a>
              </dd>
            </div>
            <div>
              <dt>Settings UTxO address</dt>
              <dd>
                <a className="mono" href={addressUrl(settings.address)} target="_blank" rel="noreferrer">
                  {shortAddress(settings.address)} ↗
                </a>
              </dd>
            </div>
          </dl>
        </section>
      )}
    </div>
  );
}
