import { useState } from "react";
import { useNow, type RunTx } from "./App";
import { buildApply, buildPropose, DEPLOYMENT, STREAM_POLICY, type SettingsView } from "./drip";
import { addressUrl, EXPLORER, formatBps, formatDateTime, formatDuration, shortAddress, shortHash } from "./format";
import type { Connected } from "./wallet";

const MAX_FEE_BPS = 100;

type Props = { settings: SettingsView | null; wallet: Connected | null; canAct: boolean; runTx: RunTx };

export function Protocol({ settings, wallet, canAct, runTx }: Props) {
  const now = useNow(1000);
  const [busy, setBusy] = useState(false);
  const [feeInput, setFeeInput] = useState("");
  const isAdmin = Boolean(settings && wallet?.credential.hash === settings.authKeyHash);
  const pending = settings?.pending ?? null;
  const ready = pending !== null && now >= pending.applyAfter;
  const feeBps = Number(feeInput);
  const feeValid = feeInput.trim() !== "" && Number.isInteger(feeBps) && feeBps >= 0 && feeBps <= MAX_FEE_BPS;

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
          Drip's protocol switches live in a Settings UTxO from IOG's contracts-library. Every new stream reads it; nobody
          can change it in one step.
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
              <span className="label">Protocol fee</span>
              <span className="figure">{formatBps(settings.feeBps)}</span>
              <span className="muted small">
                Of everything paid to the payee, held in each stream and paid once when it closes, to{" "}
                <a className="mono" href={addressUrl(settings.feeAddress)} target="_blank" rel="noreferrer">
                  {shortAddress(settings.feeAddress, 10, 4)}
                </a>
                . Capped at 1% on-chain.
              </span>
            </div>
            <div>
              <span className="label">Pending change</span>
              {pending ? (
                <>
                  <span className="figure">{describeChange(settings, pending.value)}</span>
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
            <strong>Apply.</strong> The pending value becomes current. Each stream keeps the fee it was created with, and the
            stream validator caps any fee at 1% whatever Settings says.
          </li>
        </ol>
        {settings && (
          <div className="stack">
            <h3>Admin actions</h3>
            {isAdmin ? (
              <>
                <div className="row">
                  <button
                    className="btn btn-ghost"
                    disabled={!canAct || busy}
                    onClick={() =>
                      act(settings.paused ? "Propose unpause" : "Propose pause", (w) =>
                        buildPropose(w, { paused: !settings.paused, feeBps: settings.feeBps, feeAddress: settings.feeAddress }),
                      )
                    }
                  >
                    Propose {settings.paused ? "unpause" : "pause"}
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={!canAct || busy || !ready}
                    onClick={() => act("Apply pending change", (w) => buildApply(w))}
                  >
                    Apply pending change
                  </button>
                </div>
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (feeValid)
                      act("Propose fee", (w) =>
                        buildPropose(w, { paused: settings.paused, feeBps, feeAddress: settings.feeAddress }),
                      );
                  }}
                >
                  <label htmlFor="fee" className="sr-only">
                    New fee in basis points
                  </label>
                  <input
                    id="fee"
                    className="narrow"
                    inputMode="numeric"
                    placeholder={String(settings.feeBps)}
                    value={feeInput}
                    onChange={(e) => setFeeInput(e.target.value)}
                    aria-describedby="fee-hint"
                    aria-invalid={feeInput !== "" && !feeValid ? true : undefined}
                  />
                  <button className="btn btn-ghost" disabled={!canAct || busy || !feeValid}>
                    Propose fee
                  </button>
                  <span id="fee-hint" className="hint">
                    Basis points, 0 to {MAX_FEE_BPS} (100 = 1%).
                  </span>
                </form>
              </>
            ) : (
              <p className="muted">
                Only the Settings admin key ({shortHash(settings.authKeyHash)}) can propose and apply changes.{" "}
                {wallet ? "The connected wallet is not that key." : "Connect the admin wallet to act."}
              </p>
            )}
          </div>
        )}
      </section>

      {STREAM_POLICY && settings && (
        <section className="panel" aria-labelledby="ids-h">
          <h2 id="ids-h">On-chain identifiers</h2>
          <dl className="facts">
            <div>
              <dt>Stream validator (NFT policy)</dt>
              <dd>
                <a className="mono" href={`${EXPLORER}/tokenPolicy/${STREAM_POLICY}`} target="_blank" rel="noreferrer">
                  {shortHash(STREAM_POLICY)} ↗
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

function describeChange(current: SettingsView, next: { paused: boolean; feeBps: number; feeAddress: string }): string {
  const parts: string[] = [];
  if (next.paused !== current.paused) parts.push(next.paused ? "Pause" : "Unpause");
  if (next.feeBps !== current.feeBps) parts.push(`Fee ${formatBps(next.feeBps)}`);
  if (next.feeAddress !== current.feeAddress) parts.push("New fee address");
  return parts.join(" · ") || "No change";
}
