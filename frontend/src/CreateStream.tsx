import { useRef, useState } from "react";
import type { RunTx } from "./App";
import { buildCreate, type SettingsView } from "./drip";
import { formatAda, formatBps, formatDateTime, formatDuration, formatRate, shortAddress } from "./format";
import { UNIT_MS, validateCreate, type CreateErrors, type CreateForm, type DurationUnit } from "./validate";
import type { Connected } from "./wallet";
import { flushSync } from "react-dom";

const EMPTY: CreateForm = { payee: "", amount: "", startMode: "now", startAt: "", duration: "30", unit: "days" };

type Props = { wallet: Connected | null; canAct: boolean; settings: SettingsView | null; runTx: RunTx };

export function CreateStream({ wallet, canAct, settings, runTx }: Props) {
  const [form, setForm] = useState<CreateForm>(EMPTY);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const { errors, value } = validateCreate(form, Date.now(), wallet?.lovelace ?? null);
  const shown: CreateErrors = touched ? errors : {};
  const paused = settings?.paused === true;
  const set = <K extends keyof CreateForm>(k: K, v: CreateForm[K]) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    flushSync(() => setTouched(true)); // render aria-invalid before looking for it
    if (!value) {
      // Move focus to the first field that needs fixing.
      formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
      return;
    }
    setBusy(true);
    const ok = await runTx("Create stream", (wallet) => buildCreate(wallet, value));
    setBusy(false);
    if (ok) {
      setForm(EMPTY);
      setTouched(false);
      location.hash = "#/streams";
    }
  };

  const field = (k: keyof CreateForm) => ({
    "aria-invalid": shown[k] ? true : undefined,
    "aria-describedby": shown[k] ? `${k}-err` : `${k}-hint`,
  });
  const err = (k: keyof CreateForm) =>
    shown[k] ? (
      <p id={`${k}-err`} className="field-error">
        {shown[k]}
      </p>
    ) : null;

  return (
    <div className="create">
      <section aria-labelledby="new-h" className="panel">
        <h1 id="new-h">New stream</h1>
        <p className="muted">
          Lock ADA for a payee. It accrues every second between start and end; they withdraw whenever they like and you can
          cancel at any time.
        </p>
        {paused && (
          <p className="alert" role="alert">
            The protocol is paused: new streams cannot be created right now. Withdraw and Cancel still work.
          </p>
        )}
        <form ref={formRef} onSubmit={submit} noValidate className="stack">
          <div className="field">
            <label htmlFor="payee">Payee address</label>
            <input
              id="payee"
              className="mono"
              value={form.payee}
              onChange={(e) => set("payee", e.target.value)}
              placeholder="addr_test1…"
              autoComplete="off"
              spellCheck={false}
              {...field("payee")}
            />
            <p id="payee-hint" className="hint">
              The Preprod address that receives the stream. Its owner signs withdrawals.
            </p>
            {err("payee")}
          </div>

          <div className="field">
            <label htmlFor="amount">Amount</label>
            <div className="input-suffix">
              <input
                id="amount"
                inputMode="decimal"
                value={form.amount}
                onChange={(e) => set("amount", e.target.value)}
                placeholder="100"
                autoComplete="off"
                {...field("amount")}
              />
              <span aria-hidden="true">ADA</span>
            </div>
            <p id="amount-hint" className="hint">
              {wallet?.lovelace != null ? `Balance: ${formatAda(wallet.lovelace, 2)} ADA. ` : ""}Asset: ADA (test ADA on
              Preprod).
            </p>
            {err("amount")}
          </div>

          <fieldset className="field">
            <legend>Start</legend>
            <div className="segmented">
              <label>
                <input type="radio" name="start" checked={form.startMode === "now"} onChange={() => set("startMode", "now")} />
                Now
              </label>
              <label>
                <input type="radio" name="start" checked={form.startMode === "at"} onChange={() => set("startMode", "at")} />
                At a date and time
              </label>
            </div>
            {form.startMode === "at" && (
              <>
                <label htmlFor="startAt" className="sr-only">
                  Start date and time
                </label>
                <input
                  id="startAt"
                  type="datetime-local"
                  value={form.startAt}
                  onChange={(e) => set("startAt", e.target.value)}
                  {...field("startAt")}
                />
              </>
            )}
            <p id="startAt-hint" className="hint">
              Times are in your local time zone.
            </p>
            {err("startAt")}
          </fieldset>

          <div className="field">
            <label htmlFor="duration">Duration</label>
            <div className="row">
              <input
                id="duration"
                inputMode="decimal"
                value={form.duration}
                onChange={(e) => set("duration", e.target.value)}
                className="narrow"
                {...field("duration")}
              />
              <label htmlFor="unit" className="sr-only">
                Duration unit
              </label>
              <select id="unit" value={form.unit} onChange={(e) => set("unit", e.target.value as DurationUnit)}>
                {Object.keys(UNIT_MS).map((u) => (
                  <option key={u}>{u}</option>
                ))}
              </select>
            </div>
            <p id="duration-hint" className="hint">
              From one minute to ten years.
            </p>
            {err("duration")}
          </div>

          <div className="row">
            <button className="btn btn-primary btn-lg" disabled={!canAct || busy || paused}>
              {busy ? "Creating…" : "Create stream"}
            </button>
            {!canAct && <span className="muted small">Connect a Preprod wallet to create a stream.</span>}
          </div>
        </form>
      </section>

      <aside className="panel summary-panel" aria-labelledby="sum-h">
        <h2 id="sum-h">Summary</h2>
        {value ? (
          <dl className="facts">
            <div>
              <dt>Payee</dt>
              <dd className="mono">{shortAddress(value.payeeAddress)}</dd>
            </div>
            <div>
              <dt>Total</dt>
              <dd>{formatAda(value.total, 2)} ₳</dd>
            </div>
            <div>
              <dt>Rate</dt>
              <dd>{formatRate(value.total, value.start, value.end)}</dd>
            </div>
            <div>
              <dt>Runs</dt>
              <dd>
                {formatDateTime(value.start)} → {formatDateTime(value.end)}
                <span className="muted"> ({formatDuration(value.end - value.start)})</span>
              </dd>
            </div>
          </dl>
        ) : (
          <p className="muted">Fill in the form to see the rate and the schedule.</p>
        )}
        <ul className="notes" role="list">
          <li>
            A small ADA deposit keeps the stream's UTxO above the ledger minimum; it comes back to you when the stream ends.
          </li>
          <li>
            The protocol fee{settings ? ` (now ${formatBps(settings.feeBps)})` : ""} is fixed when the stream is created. It comes out
            of what the payee receives, never from your refund, and is paid once when the stream closes. The validator caps it at 1%.
          </li>
          <li>The stream gets a unique NFT, so every wallet and explorer can tell a real stream from a copy.</li>
        </ul>
      </aside>
    </div>
  );
}
