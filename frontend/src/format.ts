// Pure display helpers. Amounts are lovelace as bigint; times are POSIX ms.

export const LOVELACE_PER_ADA = 1_000_000n;

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** 12345678n -> "12.345678"; `decimals` trims the fraction (rounding down). */
export function formatAda(lovelace: bigint, decimals = 6): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = group((abs / LOVELACE_PER_ADA).toString());
  const fraction = (abs % LOVELACE_PER_ADA).toString().padStart(6, "0").slice(0, decimals);
  return (negative ? "-" : "") + (decimals > 0 ? `${whole}.${fraction}` : whole);
}

/**
 * "12.5" -> 12500000n. Returns null for anything that is not a plain
 * non-negative decimal with at most 6 fraction digits.
 */
export function parseAda(text: string): bigint | null {
  const match = /^\s*(\d+)(?:\.(\d{0,6}))?\s*$/.exec(text.replace(/,/g, ""));
  if (!match) return null;
  const [, whole, fraction = ""] = match;
  return BigInt(whole) * LOVELACE_PER_ADA + BigInt(fraction.padEnd(6, "0"));
}

/** 93784000 -> "1d 2h 3m"; shows the two largest non-zero units. */
export function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const units: [string, number][] = [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1000],
  ];
  const parts: string[] = [];
  let rest = ms;
  for (const [label, size] of units) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0 || parts.length > 0) parts.push(`${n}${label}`);
  }
  return (parts.filter((p) => !p.startsWith("0")).slice(0, 2).join(" ")) || "<1s";
}

/** The stream's rate in the most readable unit, e.g. "8.640000 ADA/day". */
export function formatRate(total: bigint, start: number, end: number): string {
  const span = BigInt(end - start);
  if (span <= 0n) return "—";
  const units: [string, bigint][] = [
    ["second", 1000n],
    ["minute", 60_000n],
    ["hour", 3_600_000n],
    ["day", 86_400_000n],
  ];
  // Smallest unit that streams at least 1 ADA, else per day.
  for (const [label, size] of units) {
    const perUnit = (total * size) / span;
    if (perUnit >= LOVELACE_PER_ADA || label === "day") return `${formatAda(perUnit)} ADA/${label}`;
  }
  return "—";
}

/** "addr_test1qrh7whep…t3cfja": keeps the network prefix readable. */
export function shortAddress(address: string, head = 12, tail = 6): string {
  return address.length <= head + tail + 1 ? address : `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function shortHash(hash: string): string {
  return hash.length <= 14 ? hash : `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

export const EXPLORER = "https://preprod.cardanoscan.io";
export const txUrl = (hash: string) => `${EXPLORER}/transaction/${hash}`;
export const addressUrl = (address: string) => `${EXPLORER}/address/${address}`;

/** Local date and time, e.g. "11 Dec 2026, 14:05". */
export function formatDateTime(ms: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(ms);
}

/** Basis points as a percentage: 25 -> "0.25%". */
export const formatBps = (bps: number) => `${(bps / 100).toFixed(2)}%`;
