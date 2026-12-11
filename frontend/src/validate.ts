// Validation of the "New stream" form. Pure: `now` and the wallet balance are
// passed in, so every message is unit-tested.
import { deserializeAddress } from "@meshsdk/core";
import { LOVELACE_PER_ADA, formatAda, parseAda } from "./format";
import type { CreateInput } from "./drip";

export type DurationUnit = "minutes" | "hours" | "days" | "weeks";
export const UNIT_MS: Record<DurationUnit, number> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000,
};

export type CreateForm = {
  payee: string;
  amount: string;
  startMode: "now" | "at";
  /** `<input type="datetime-local">` value, local time. */
  startAt: string;
  duration: string;
  unit: DurationUnit;
};

export type CreateErrors = Partial<Record<keyof CreateForm, string>>;

/** ADA kept aside for the stream UTxO's deposit and the network fee. */
export const RESERVE_LOVELACE = 4n * LOVELACE_PER_ADA;
const MIN_TOTAL = LOVELACE_PER_ADA;
const MAX_SPAN_MS = 10 * 365 * 86_400_000;

export function validateCreate(
  form: CreateForm,
  now: number,
  balance: bigint | null,
): { errors: CreateErrors; value?: CreateInput } {
  const errors: CreateErrors = {};

  const payee = form.payee.trim();
  if (!payee) errors.payee = "Enter the payee's address.";
  else if (payee.startsWith("addr1")) errors.payee = "This is a mainnet address. Drip runs on Preprod: use an addr_test1… address.";
  else if (payee.startsWith("stake")) errors.payee = "This is a stake (reward) address. Use the payee's payment address (addr_test1…).";
  else if (!payee.startsWith("addr_test1")) errors.payee = "A Preprod address starts with addr_test1.";
  else {
    try {
      const { pubKeyHash, scriptHash } = deserializeAddress(payee);
      if (scriptHash)
        errors.payee =
          "This is a script address. A stream pays a wallet (key) address: Drip refuses script payees, whose share on cancel could get locked.";
      else if (!pubKeyHash) errors.payee = "This address has no payment credential.";
    } catch {
      errors.payee = "This address is not valid: check for a missing or mistyped character.";
    }
  }

  const total = parseAda(form.amount);
  if (!form.amount.trim()) errors.amount = "Enter the amount to stream.";
  else if (total === null) errors.amount = "Use a number such as 25 or 12.5 (at most 6 decimals).";
  else if (total < MIN_TOTAL) errors.amount = "Stream at least 1 ADA.";
  else if (balance !== null && total + RESERVE_LOVELACE > balance) {
    errors.amount = `Your wallet holds ${formatAda(balance, 2)} ADA. A stream also needs about ${formatAda(RESERVE_LOVELACE, 0)} ADA for the deposit (refunded) and the fee.`;
  }

  let start = now;
  if (form.startMode === "at") {
    start = new Date(form.startAt).getTime();
    if (!form.startAt || Number.isNaN(start)) errors.startAt = "Pick a start date and time.";
    else if (start < now - 60_000) errors.startAt = "The start time is in the past. Choose “Now” or a later time.";
  }

  const amount = Number(form.duration);
  const span = amount * UNIT_MS[form.unit];
  if (!form.duration.trim() || !Number.isFinite(amount) || amount <= 0) errors.duration = "Enter a duration greater than zero.";
  else if (span < 60_000) errors.duration = "A stream lasts at least 1 minute.";
  else if (span > MAX_SPAN_MS) errors.duration = "A stream lasts at most 10 years.";

  if (Object.keys(errors).length > 0) return { errors };
  return { errors, value: { payeeAddress: payee, total: total!, start, end: start + Math.round(span) } };
}
