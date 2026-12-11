// The ONE seam between the UI and the chain / the off-chain package
// (drip-off-chain, ../off-chain). Every chain read, datum decode and
// transaction build the UI does goes through this file, so following a change
// in the off-chain API is a one-file change.
//
// Reads go to Koios preprod (key-free, CORS open): no secret ever reaches the
// browser. Transactions are built with Mesh's TxBuilder, signed and submitted
// by the user's CIP-30 wallet.
import {
  type BuiltTx,
  deserializeDatum,
  KoiosProvider,
  serializeAddressObj,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import { decodeSettings, findSettingsUtxo, ProtocolSettings, settingsRefFor, type SettingsDeployment } from "drip-off-chain";

export const NETWORK = "preprod" as const;
export const NETWORK_ID = 0;
export const KOIOS_URL = "https://preprod.koios.rest/api/v1";

// Not `new KoiosProvider(KOIOS_URL)`: the URL form always sends
// "Authorization: Bearer undefined", which Koios answers with HTTP 403.
export const provider = new KoiosProvider("preprod");
export const newBuilder = () => new TxBuilder({ network: NETWORK, provider });

/** A key (signs) or a script (authorizes by withdraw-0), as the datum holds it. */
export type Credential = { kind: "key" | "script"; hash: string };

/** The stream datum (on-chain `drip/types.StreamDatum`), addresses as bech32. */
export type StreamDatum = {
  payer: Credential;
  payerAddress: string;
  payee: Credential;
  payeeAddress: string;
  /** "" + "" is ADA. */
  assetPolicy: string;
  assetName: string;
  total: bigint;
  /** POSIX ms. */
  start: number;
  end: number;
  withdrawn: bigint;
  deposit: bigint;
  feeBps: number;
  feeAddress: string;
};

export type Stream = {
  /** The stream NFT name: blake2b_256(cbor(seed)). */
  id: string;
  utxo: UTxO;
  datum: StreamDatum;
};

/**
 * Where Drip lives on preprod. Filled in after lane A's preprod deploy (its
 * README lists the script hash and the Settings deployment); until then the UI
 * shows "not deployed yet" and offers the demo data.
 */
export type Deployment = {
  /** Hash of the parameterised `stream` validator = the stream NFT policy id. */
  streamScriptHash: string;
  settings: SettingsDeployment;
};
export const DEPLOYMENT: Deployment | null = null;

// ---------------------------------------------------------------- the math

/**
 * Amount earned by `now`: mirrors on-chain `vested_quantity` (floor, clamps
 * to [0, total], never decreases in `now`). Requires start < end.
 */
export function earnedAt(total: bigint, start: number, end: number, now: number): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

/** Protocol fee on a payout, floored, as the validator computes it. */
export const feeOf = (amount: bigint, feeBps: number) => (amount * BigInt(feeBps)) / 10_000n;

/** Earned but not yet withdrawn at `now`. */
export function withdrawableAt(d: StreamDatum, now: number): bigint {
  const due = earnedAt(d.total, d.start, d.end, now) - d.withdrawn;
  return due > 0n ? due : 0n;
}

export type CancelQuote = {
  /** The time the validator uses: the transaction's validity upper bound. */
  at: number;
  /** Earned and not yet withdrawn at `at`, fee included. */
  due: bigint;
  fee: bigint;
  toPayee: bigint;
  /** Unearned remainder back to the payer (deposit not included). */
  toPayer: bigint;
  deposit: bigint;
};

/** The split a Cancel valid until `at` pays out (spec: Cancel uses the upper bound). */
export function cancelQuote(d: StreamDatum, at: number): CancelQuote {
  const due = withdrawableAt(d, at);
  const fee = feeOf(due, d.feeBps);
  return { at, due, fee, toPayee: due - fee, toPayer: d.total - d.withdrawn - due, deposit: d.deposit };
}

// ---------------------------------------------------------------- decoding

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
};

function constr(d: PlutusJson | undefined, what: string): number {
  // Every JS object has a `constructor` property: check its type, not its presence.
  const c = d?.constructor;
  if (typeof c !== "number" && typeof c !== "bigint") throw new Error(`${what}: not a constructor`);
  return Number(c);
}

function int(d: PlutusJson | undefined, what: string): bigint {
  if (typeof d?.int !== "number" && typeof d?.int !== "bigint") throw new Error(`${what}: not an integer`);
  return BigInt(d.int);
}

function bytes(d: PlutusJson | undefined, what: string): string {
  if (typeof d?.bytes !== "string") throw new Error(`${what}: not bytes`);
  return d.bytes;
}

function credential(d: PlutusJson | undefined, what: string): Credential {
  const c = constr(d, what);
  if (c > 1) throw new Error(`${what}: not a credential`);
  return { kind: c === 0 ? "key" : "script", hash: bytes(d!.fields?.[0], what) };
}

function address(d: PlutusJson | undefined, what: string): string {
  constr(d, what);
  credential(d!.fields?.[0], what);
  // serializeAddressObj takes the Plutus JSON form of cardano/address.Address.
  return serializeAddressObj(d as Parameters<typeof serializeAddressObj>[0], NETWORK_ID);
}

/** Decode a stream UTxO's inline datum (CBOR hex). Throws on any other shape. */
export function decodeStreamDatum(cbor: string): StreamDatum {
  const json = deserializeDatum<PlutusJson>(cbor);
  if (constr(json, "datum") !== 0 || json.fields?.length !== 13) {
    throw new Error("Not a Drip stream datum");
  }
  const f = json.fields;
  const datum: StreamDatum = {
    payer: credential(f[0], "payer"),
    payerAddress: address(f[1], "payer_address"),
    payee: credential(f[2], "payee"),
    payeeAddress: address(f[3], "payee_address"),
    assetPolicy: bytes(f[4], "asset_policy"),
    assetName: bytes(f[5], "asset_name"),
    total: int(f[6], "total"),
    start: Number(int(f[7], "start")),
    end: Number(int(f[8], "end")),
    withdrawn: int(f[9], "withdrawn"),
    deposit: int(f[10], "deposit"),
    feeBps: Number(int(f[11], "fee_bps")),
    feeAddress: address(f[12], "fee_address"),
  };
  if (!(datum.start < datum.end) || datum.total <= 0n || datum.withdrawn < 0n || datum.withdrawn > datum.total) {
    throw new Error("Stream datum breaks its invariants");
  }
  return datum;
}

// ---------------------------------------------------------------- chain reads

/** A UTxO as Koios `credential_utxos` (extended) returns it. */
export type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  datum_hash: string | null;
  inline_datum: { bytes: string } | null;
  asset_list: { policy_id: string; asset_name: string | null; quantity: string }[] | null;
};

export function koiosToUtxo(row: KoiosUtxo): UTxO {
  return {
    input: { txHash: row.tx_hash, outputIndex: row.tx_index },
    output: {
      address: row.address,
      amount: [
        { unit: "lovelace", quantity: row.value },
        ...(row.asset_list ?? []).map((a) => ({ unit: a.policy_id + (a.asset_name ?? ""), quantity: a.quantity })),
      ],
      dataHash: row.datum_hash ?? undefined,
      plutusData: row.inline_datum?.bytes,
    },
  };
}

/**
 * A genuine stream: holds exactly one NFT of the stream policy (only the
 * validator can mint one) and a well-formed datum. Anyone can send junk to the
 * script address; such UTxOs return null and are never shown.
 */
export function toStream(row: KoiosUtxo, policyId: string): Stream | null {
  const nfts = (row.asset_list ?? []).filter((a) => a.policy_id === policyId);
  if (nfts.length !== 1 || nfts[0].quantity !== "1" || !row.inline_datum) return null;
  try {
    return { id: nfts[0].asset_name ?? "", utxo: koiosToUtxo(row), datum: decodeStreamDatum(row.inline_datum.bytes) };
  } catch {
    return null;
  }
}

async function koios<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${KOIOS_URL}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Koios (the preprod indexer) answered HTTP ${res.status} for ${path}`);
  return res.json() as Promise<T>;
}

/** Every live stream on preprod, whatever stake credential its address carries. */
export async function listStreams(): Promise<Stream[]> {
  if (!DEPLOYMENT) return [];
  const hash = DEPLOYMENT.streamScriptHash;
  const rows = await koios<KoiosUtxo[]>("credential_utxos", { _payment_credentials: [hash], _extended: true });
  return rows.flatMap((r) => toStream(r, hash) ?? []).sort((a, b) => b.datum.start - a.datum.start);
}

/** The chain's "now" (latest block time, POSIX ms): validity bounds start from it, not the local clock. */
export async function chainNow(): Promise<number> {
  const [tip] = await koios<{ block_time: number }[]>("tip");
  return tip.block_time * 1000;
}

export type SettingsView = ReturnType<typeof decodeSettings>["state"] & {
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity end and its apply. */
  applyDelay: number;
  address: string;
};

/** The current protocol Settings, or null before deployment / when not found. */
export async function readSettings(): Promise<SettingsView | null> {
  if (!DEPLOYMENT) return null;
  const ref = settingsRefFor(DEPLOYMENT.settings, NETWORK_ID);
  const utxo = await findSettingsUtxo(provider, ref);
  if (!utxo?.output.plutusData) return null;
  const { authKeyHash, applyDelay } = DEPLOYMENT.settings;
  return { ...decodeSettings(utxo.output.plutusData).state, authKeyHash, applyDelay, address: ref.address };
}

// ---------------------------------------------------------------- transactions

/**
 * How long a Cancel transaction stays valid. The validator pays the payee as
 * of the validity END, so a short window keeps the payer's refund close to
 * what the preview shows.
 */
export const CANCEL_TTL_MS = 5 * 60_000;

export type CreateInput = { payeeAddress: string; total: bigint; start: number; end: number };

// shortcut: lane A's stream builders (createStreamParts, withdrawParts,
// cancelParts in off-chain/src/stream.ts) are not published yet; wire them here
// when off-chain/API.md lands.
function notDeployed(): never {
  throw new Error("Drip is not deployed on preprod yet: transactions are disabled.");
}

export async function buildCreate(_wallet: TxWallet, _input: CreateInput): Promise<BuiltTx> {
  return notDeployed();
}

export async function buildWithdraw(_wallet: TxWallet, _stream: Stream, _amount: bigint, _validFrom: number): Promise<BuiltTx> {
  return notDeployed();
}

export async function buildCancel(_wallet: TxWallet, _stream: Stream, _validTo: number): Promise<BuiltTx> {
  return notDeployed();
}

// ---------------------------------------------------------------- settings (admin)

async function settingsClient(wallet: TxWallet) {
  if (!DEPLOYMENT) notDeployed();
  return new ProtocolSettings({ provider, wallet, network: NETWORK, deployment: DEPLOYMENT.settings });
}

// `now` is passed explicitly: the library's default chainTime() calls a
// Blockfrost-only endpoint ("blocks/latest") that Koios does not have.
export async function buildProposePause(wallet: TxWallet, paused: boolean): Promise<BuiltTx> {
  return (await (await settingsClient(wallet)).proposePaused(paused, await chainNow())).built;
}

export async function buildApply(wallet: TxWallet): Promise<BuiltTx> {
  return (await settingsClient(wallet)).apply(await chainNow());
}
