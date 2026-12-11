import { shortHash, txUrl } from "./format";

export type TxEvent = {
  id: number;
  label: string;
  status: "building" | "signing" | "submitting" | "confirming" | "confirmed" | "sent" | "failed";
  hash?: string;
  error?: string;
};

const TEXT: Record<TxEvent["status"], string> = {
  building: "Building the transaction…",
  signing: "Waiting for your signature in the wallet…",
  submitting: "Submitting…",
  confirming: "Submitted. Waiting for a block…",
  confirmed: "Confirmed on-chain.",
  sent: "Submitted; not seen in a block yet. Check the explorer.",
  failed: "Failed.",
};

/** Transaction progress, announced politely to screen readers. */
export function Toasts({ events, onDismiss }: { events: TxEvent[]; onDismiss: (id: number) => void }) {
  return (
    <section className="toasts" aria-live="polite" aria-label="Transactions">
      {events.slice(0, 4).map((e) => (
        <div key={e.id} className={`toast toast-${e.status}`} role={e.status === "failed" ? "alert" : "status"}>
          <div className="toast-body">
            <strong>{e.label}</strong>
            <span>{TEXT[e.status]}</span>
            {e.error && <span className="toast-error">{e.error}</span>}
            {e.hash && (
              <a href={txUrl(e.hash)} target="_blank" rel="noreferrer" className="mono">
                {shortHash(e.hash)} on Cardanoscan ↗
              </a>
            )}
          </div>
          <button className="toast-close" onClick={() => onDismiss(e.id)} aria-label={`Dismiss ${e.label}`}>
            ×
          </button>
        </div>
      ))}
    </section>
  );
}
