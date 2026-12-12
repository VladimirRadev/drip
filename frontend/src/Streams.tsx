import { useEffect, useRef, useState } from "react";
import { useNow, type RunTx } from "./App";
import {
  buildCancel,
  buildWithdraw,
  CANCEL_TTL_MS,
  cancelQuote,
  FEE_OUTPUT_MIN,
  NETWORK_FEE_ESTIMATE,
  chainNow,
  earnedAt,
  withdrawable,
  withdrawNet,
  type Stream,
} from "./drip";
import { addressUrl, formatAda, formatBps, formatDateTime, formatDuration, formatRate, shortAddress, shortHash } from "./format";

/** Live counters re-render every 100 ms (spec: recomputed each 100 ms). */
const TICK_MS = 100;
const QUOTE_MS = 5_000;

type Props = {
  streams: Stream[];
  me: string | null;
  loading: boolean;
  error: string | null;
  canAct: boolean;
  connected: boolean;
  runTx: RunTx;
};

export function Streams({ streams, me, loading, error, canAct, connected, runTx }: Props) {
  const incoming = me ? streams.filter((s) => s.datum.payee.hash === me) : [];
  const outgoing = me ? streams.filter((s) => s.datum.payer.hash === me) : [];

  return (
    <div className="stack-lg">
      {!connected && <Hero />}
      {error && (
        <p className="alert" role="alert">
          Could not load streams: {error}. Retrying every 30 seconds.
        </p>
      )}
      {connected && <Summary incoming={incoming} outgoing={outgoing} />}
      {connected && (
        <section aria-labelledby="in-h" className="stack">
          <div className="section-head">
            <h2 id="in-h">Incoming</h2>
            <p className="muted">Streams paying this wallet. Withdraw what has accrued at any time.</p>
          </div>
          {loading ? (
            <Skeleton />
          ) : incoming.length === 0 ? (
            <Empty>No one is streaming to this wallet yet. Share your address with a payer to receive a stream.</Empty>
          ) : (
            <div className="grid">
              {incoming.map((s) => (
                <IncomingCard key={s.streamId} stream={s} canAct={canAct} runTx={runTx} />
              ))}
            </div>
          )}
        </section>
      )}
      {connected && (
        <section aria-labelledby="out-h" className="stack">
          <div className="section-head">
            <h2 id="out-h">Outgoing</h2>
            <p className="muted">Streams this wallet pays. Cancel any time: the payee keeps what was earned.</p>
          </div>
          {loading ? (
            <Skeleton />
          ) : outgoing.length === 0 ? (
            <Empty>
              You are not streaming to anyone. <a href="#/new">Start a stream</a>.
            </Empty>
          ) : (
            <div className="grid">
              {outgoing.map((s) => (
                <OutgoingCard key={s.streamId} stream={s} canAct={canAct} runTx={runTx} />
              ))}
            </div>
          )}
        </section>
      )}
      <NetworkList streams={streams} loading={loading} />
    </div>
  );
}

function Hero() {
  return (
    <section className="hero" aria-labelledby="hero-h">
      <div>
        <p className="eyebrow">Payment streams on Cardano</p>
        <h1 id="hero-h">Pay by the second.</h1>
        <p className="lead">
          Lock ADA for a payee over any period. They withdraw what has accrued whenever they like. Cancel at any moment
          and one transaction splits the funds exactly: earned to the payee, the rest back to you.
        </p>
        <p className="muted">Connect a Preprod wallet (top right) to see your streams, or browse every live stream below.</p>
      </div>
      <ul className="hero-points" role="list">
        <li>
          <strong>Per-second accrual</strong>
          <span>The validator computes the earned amount from the transaction's validity range: no oracle, no keeper.</span>
        </li>
        <li>
          <strong>Fair cancel</strong>
          <span>The payee is paid up to the validity end, so neither side can move time in its favour.</span>
        </li>
        <li>
          <strong>Governed by the contracts-library</strong>
          <span>Fee and pause live in an IOG Settings UTxO, changed only by propose → apply with a delay.</span>
        </li>
      </ul>
    </section>
  );
}

function Summary({ incoming, outgoing }: { incoming: Stream[]; outgoing: Stream[] }) {
  const now = useNow(TICK_MS);
  const available = incoming.reduce((a, s) => a + withdrawable(s.datum, now), 0n);
  const locked = outgoing.reduce((a, s) => a + s.datum.total - earnedAt(s.datum.total, s.datum.start, s.datum.end, now), 0n);
  const perDay = (list: Stream[]) =>
    list
      .filter((s) => s.datum.start <= now && now < s.datum.end)
      .reduce((a, s) => a + (s.datum.total * 86_400_000n) / BigInt(s.datum.end - s.datum.start), 0n);
  return (
    <section className="summary" aria-label="Totals">
      <div>
        <span className="label">Available to withdraw</span>
        <span className="figure ticker">{formatAda(available)} ₳</span>
      </div>
      <div>
        <span className="label">Earning now</span>
        <span className="figure">{formatAda(perDay(incoming), 2)} ₳/day</span>
      </div>
      <div>
        <span className="label">Still locked in your streams</span>
        <span className="figure ticker">{formatAda(locked)} ₳</span>
      </div>
      <div>
        <span className="label">Paying out</span>
        <span className="figure">{formatAda(perDay(outgoing), 2)} ₳/day</span>
      </div>
    </section>
  );
}

type Phase = "scheduled" | "streaming" | "ended";
const phaseOf = (s: Stream, now: number): Phase =>
  now < s.datum.start ? "scheduled" : now < s.datum.end ? "streaming" : "ended";
const PHASE_LABEL: Record<Phase, string> = { scheduled: "Scheduled", streaming: "Streaming", ended: "Fully earned" };

function Party({ label, address }: { label: string; address: string }) {
  return (
    <span className="party">
      {label}{" "}
      <a className="mono" href={addressUrl(address)} target="_blank" rel="noreferrer" title={address}>
        {shortAddress(address)}
      </a>
    </span>
  );
}

function Progress({ stream, now }: { stream: Stream; now: number }) {
  const { total, start, end, withdrawn } = stream.datum;
  const earned = earnedAt(total, start, end, now);
  const pct = (x: bigint) => Number((x * 10_000n) / total) / 100;
  return (
    <div
      className="progress"
      role="progressbar"
      aria-label="Share of the stream earned"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.floor(pct(earned))}
      aria-valuetext={`${pct(earned).toFixed(1)}% earned, ${pct(withdrawn).toFixed(1)}% withdrawn`}
    >
      <span className="progress-earned" style={{ width: `${pct(earned)}%` }} />
      <span className="progress-withdrawn" style={{ width: `${pct(withdrawn)}%` }} />
    </div>
  );
}

function Timing({ stream, now }: { stream: Stream; now: number }) {
  const { start, end } = stream.datum;
  return (
    <>
      <div>
        <dt>{now < start ? "Starts" : "Started"}</dt>
        <dd>
          {formatDateTime(start)}
          {now < start && <span className="muted"> · in {formatDuration(start - now)}</span>}
        </dd>
      </div>
      <div>
        <dt>{now < end ? "Ends" : "Ended"}</dt>
        <dd>
          {formatDateTime(end)}
          {now < end && <span className="muted"> · in {formatDuration(end - now)}</span>}
        </dd>
      </div>
    </>
  );
}

function IncomingCard({ stream, canAct, runTx }: { stream: Stream; canAct: boolean; runTx: RunTx }) {
  const now = useNow(TICK_MS);
  const [busy, setBusy] = useState(false);
  const d = stream.datum;
  const available = withdrawable(d, now);
  const net = withdrawNet(d, available);
  const phase = phaseOf(stream, now);

  const withdraw = async () => {
    setBusy(true);
    await runTx("Withdraw", async (wallet) => {
      // The validator reads "now" from the validity lower bound: use the chain's clock.
      const at = await chainNow();
      const amount = withdrawable(d, at);
      if (amount <= 0n) throw new Error("Nothing has accrued yet on the chain clock. Try again in a few seconds.");
      return buildWithdraw(wallet, stream, amount, at);
    });
    setBusy(false);
  };

  return (
    <article className="card" aria-labelledby={`s-${stream.streamId}`}>
      <header className="card-head">
        <span className={`badge badge-${phase}`}>{PHASE_LABEL[phase]}</span>
        <Party label="from" address={d.payerAddress} />
      </header>
      <h3 id={`s-${stream.streamId}`} className="sr-only">
        Incoming stream {shortHash(stream.streamId)}
      </h3>
      <div>
        <span className="label">Available to withdraw</span>
        <p className="big ticker">
          {formatAda(available)} <span className="unit">₳</span>
        </p>
      </div>
      <Progress stream={stream} now={now} />
      <dl className="facts">
        <div>
          <dt>Earned</dt>
          <dd>
            {formatAda(earnedAt(d.total, d.start, d.end, now), 2)} of {formatAda(d.total, 2)} ₳
          </dd>
        </div>
        <div>
          <dt>Rate</dt>
          <dd>{formatRate(d.total, d.start, d.end)}</dd>
        </div>
        <Timing stream={stream} now={now} />
        <div>
          <dt>Withdrawn</dt>
          <dd>{formatAda(d.withdrawn, 2)} ₳</dd>
        </div>
        <div>
          <dt>Protocol fee</dt>
          <dd>{formatBps(d.feeBps)}, held in the stream and paid once when it closes</dd>
        </div>
      </dl>
      {d.payee.kind === "script" && (
        // The validator binds payee_address only for key payees; a script payee must check it.
        <p className="alert" role="note">
          The payee is a script. If the payer cancels, the payee&apos;s share goes to{" "}
          <a className="mono" href={addressUrl(d.payeeAddress)} target="_blank" rel="noreferrer">
            {shortAddress(d.payeeAddress)}
          </a>
          . The contract can bind only key payees to their address: check that this address belongs to the payee.
        </p>
      )}
      <div className="card-foot">
        <button className="btn btn-primary" onClick={withdraw} disabled={!canAct || busy || available <= 0n}>
          {busy ? "Withdrawing…" : "Withdraw"}
        </button>
        <span className="muted small">
          {!canAct
            ? "Connect the payee wallet to withdraw."
            : available <= 0n
              ? "Nothing has accrued yet."
              : net > 0n
                ? `Your wallet gains ≈ ${formatAda(net, 2)} ₳ after the protocol and network fees.`
                : `Withdrawing now costs more in fees than it pays (network fee ≈${formatAda(NETWORK_FEE_ESTIMATE, 2)} ₳). Wait until more has accrued.`}
        </span>
      </div>
    </article>
  );
}

function OutgoingCard({ stream, canAct, runTx }: { stream: Stream; canAct: boolean; runTx: RunTx }) {
  const now = useNow(TICK_MS);
  const [confirming, setConfirming] = useState(false);
  const d = stream.datum;
  const earned = earnedAt(d.total, d.start, d.end, now);
  const phase = phaseOf(stream, now);

  return (
    <article className="card" aria-labelledby={`s-${stream.streamId}`}>
      <header className="card-head">
        <span className={`badge badge-${phase}`}>{PHASE_LABEL[phase]}</span>
        <Party label="to" address={d.payeeAddress} />
      </header>
      <h3 id={`s-${stream.streamId}`} className="sr-only">
        Outgoing stream {shortHash(stream.streamId)}
      </h3>
      <div>
        <span className="label">Streamed so far</span>
        <p className="big ticker">
          {formatAda(earned)} <span className="unit">of {formatAda(d.total, 2)} ₳</span>
        </p>
      </div>
      <Progress stream={stream} now={now} />
      <dl className="facts">
        <div>
          <dt>Still locked</dt>
          <dd>{formatAda(d.total - earned, 2)} ₳</dd>
        </div>
        <div>
          <dt>Rate</dt>
          <dd>{formatRate(d.total, d.start, d.end)}</dd>
        </div>
        <Timing stream={stream} now={now} />
        <div>
          <dt>Payee withdrew</dt>
          <dd>{formatAda(d.withdrawn, 2)} ₳</dd>
        </div>
        <div>
          <dt>Your deposit</dt>
          <dd>{formatAda(d.deposit, 2)} ₳, refunded at the end</dd>
        </div>
      </dl>
      <div className="card-foot">
        <button className="btn btn-danger" onClick={() => setConfirming(true)} disabled={!canAct}>
          Cancel stream…
        </button>
        {!canAct && <span className="muted small">Connect the payer wallet to cancel.</span>}
      </div>
      {confirming && (
        <CancelDialog
          stream={stream}
          onClose={() => setConfirming(false)}
          onConfirm={(validUntil) => {
            setConfirming(false);
            runTx("Cancel stream", async (wallet) => buildCancel(wallet, stream, validUntil));
          }}
        />
      )}
    </article>
  );
}

function CancelDialog({ stream, onClose, onConfirm }: { stream: Stream; onClose: () => void; onConfirm: (validUntil: number) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState<Awaited<ReturnType<typeof cancelQuote>> | null>(null);
  const deposit = stream.datum.deposit;

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  // Re-quote at each new block; the transaction is built with the quote on screen.
  useEffect(() => {
    let live = true;
    const read = () => cancelQuote(stream.datum).then((x) => live && setQ(x), () => {}); // a failed read keeps the last quote
    read();
    const id = setInterval(read, QUOTE_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [stream.datum]);

  return (
    <dialog ref={ref} className="dialog" aria-labelledby="cancel-h" aria-describedby="cancel-d" onClose={onClose}>
      <h2 id="cancel-h">Cancel this stream?</h2>
      <p id="cancel-d" className="muted">
        One transaction pays the payee everything earned and returns the rest to you. The validator counts earnings up
        to the transaction's validity end (the latest block's time + {formatDuration(CANCEL_TTL_MS)}), so the payee is
        never paid less than earned when it lands.
      </p>
      {!q ? (
        <p className="muted">Reading the latest block…</p>
      ) : (
      <table className="split">
        <caption className="sr-only">Split if signed now</caption>
        <tbody>
          <tr>
            <th scope="row">
              Payee receives
              <span className="muted small"> to {shortAddress(stream.datum.payeeAddress)}</span>
            </th>
            <td className="ticker">{formatAda(q.payeeShare)} ₳</td>
          </tr>
          <tr>
            <th scope="row">
              Protocol fee ({formatBps(stream.datum.feeBps)})
              <span className="muted small"> on everything paid to the payee, paid once now as the stream closes (includes the fee held from earlier withdrawals)</span>
            </th>
            <td className="ticker">{formatAda(q.fee)} ₳</td>
          </tr>
          {q.topUps > 0n && (
            <tr>
              <th scope="row">
                Ledger minimum top-up
                <span className="muted small"> paid by you: every payout output must hold ≈{formatAda(FEE_OUTPUT_MIN, 2)} ₳</span>
              </th>
              <td className="ticker">−{formatAda(q.topUps)} ₳</td>
            </tr>
          )}
          <tr>
            <th scope="row">Network fee (estimate)</th>
            <td className="ticker">−{formatAda(NETWORK_FEE_ESTIMATE)} ₳</td>
          </tr>
          <tr className="split-total">
            <th scope="row">
              Your wallet gets back
              <span className="muted small"> unearned {formatAda(q.payerRefund, 2)} + deposit {formatAda(deposit, 2)}, minus the costs above</span>
            </th>
            <td className="ticker">≈ {formatAda(q.payerNet)} ₳</td>
          </tr>
        </tbody>
      </table>
      )}
      <p className="muted small">
        The payee and fee amounts are exact: the transaction is built with this validity end. They move with each new
        block until you sign; the min-ADA top-up and the network fee are estimates.
      </p>
      <form method="dialog" className="row end">
        <button className="btn btn-ghost" autoFocus>
          Keep streaming
        </button>
        <button type="button" className="btn btn-danger" disabled={!q} onClick={() => q && onConfirm(q.validUntil)}>
          Cancel stream and sign
        </button>
      </form>
    </dialog>
  );
}

function NetworkList({ streams, loading }: { streams: Stream[]; loading: boolean }) {
  const now = useNow(1000);
  const locked = streams.reduce((a, s) => a + s.datum.total - s.datum.withdrawn, 0n);
  return (
    <section aria-labelledby="net-h" className="stack">
      <div className="section-head">
        <h2 id="net-h">All streams on Preprod</h2>
        <p className="muted">
          {loading
            ? "Loading…"
            : `${streams.length} live ${streams.length === 1 ? "stream" : "streams"} · ${formatAda(locked, 2)} ₳ not yet withdrawn`}
        </p>
      </div>
      {!loading && streams.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Stream</th>
                <th scope="col">Payer</th>
                <th scope="col">Payee</th>
                <th scope="col" className="num">
                  Total
                </th>
                <th scope="col" className="num">
                  Earned
                </th>
                <th scope="col">Ends</th>
              </tr>
            </thead>
            <tbody>
              {streams.map((s) => (
                <tr key={s.streamId}>
                  <td className="mono">{shortHash(s.streamId)}</td>
                  <td className="mono">{shortAddress(s.datum.payerAddress, 10, 4)}</td>
                  <td className="mono">{shortAddress(s.datum.payeeAddress, 10, 4)}</td>
                  <td className="num">{formatAda(s.datum.total, 2)} ₳</td>
                  <td className="num">
                    {Number((earnedAt(s.datum.total, s.datum.start, s.datum.end, now) * 1000n) / s.datum.total) / 10}%
                  </td>
                  <td>{now < s.datum.end ? `in ${formatDuration(s.datum.end - now)}` : "ended"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="empty">{children}</p>;
}

function Skeleton() {
  return (
    <div className="grid" aria-busy="true" aria-label="Loading streams">
      <div className="card skeleton" />
      <div className="card skeleton" />
    </div>
  );
}
