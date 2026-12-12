// The ONE seam between the UI and the chain / the off-chain package
// (drip-off-chain = ../off-chain, see off-chain/API.md). Every chain read,
// datum decode and transaction build the UI does goes through this file.
//
// Reads go to Koios preprod (key-free, CORS open): no secret ever reaches the
// browser. Transactions are built with Mesh's TxBuilder from the package's
// parts, then signed and submitted by the user's CIP-30 wallet.
import { type BuiltTx, deserializeAddress, KoiosProvider, toMeshUtxo, TxBuilder, type TxWallet, type UTxO } from "@meshsdk/core";
import { deserializeTxUnspentOutput } from "@meshsdk/core-cst";
import {
  cancelParts,
  cancelSplit,
  createStreamParts,
  decodeSettings,
  earnedAt,
  feeOf,
  withdrawFee,
  findSettingsUtxo,
  ProtocolSettings,
  type SettingsDeployment,
  type SettingsState,
  settingsRefFor,
  type StreamDatum,
  streamPolicyId,
  type StreamSettingsValue,
  type StreamUtxo,
  toStreamUtxo,
  withdrawable,
  withdrawParts,
} from "drip-off-chain";

export { cancelSplit, earnedAt, feeOf, withdrawable, withdrawFee };
export type { StreamDatum };
export type Stream = StreamUtxo;

export const NETWORK = "preprod" as const;
export const NETWORK_ID = 0;
// Koios preprod, through a same-origin path: Koios answers browsers without an
// Access-Control-Allow-Origin header, so the dev server (vite.config.ts) and
// Netlify (public/_redirects) proxy /koios/* to https://preprod.koios.rest/api/v1/*.
export const KOIOS_URL = "/koios";

// The network-name form, not `new KoiosProvider(url)`: the URL form always
// sends "Authorization: Bearer undefined", which Koios answers with HTTP 403.
export const provider = new KoiosProvider("preprod");
// shortcut: re-points Mesh's internal axios instance at the proxy; revisit if
// a Mesh release lets KoiosProvider take a base URL without a token.
(provider as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = KOIOS_URL;
const newBuilder = () => new TxBuilder({ network: NETWORK, provider });

// The preprod Settings deployment lane A's CLI writes (public data: a seed
// UTxO, a key hash, a delay). Everything else is derived from it. A glob, so
// the app still builds, and says "not deployed", while the file is absent.
const found = Object.values(
  import.meta.glob<SettingsDeployment>("../../off-chain/settings.preprod.json", { eager: true, import: "default" }),
);
export const DEPLOYMENT: SettingsDeployment | null = found[0] ?? null;
export const SETTINGS_REF = DEPLOYMENT ? settingsRefFor(DEPLOYMENT, NETWORK_ID) : null;
/** Hash of the stream validator = the stream NFT policy id. */
export const STREAM_POLICY = SETTINGS_REF ? streamPolicyId(SETTINGS_REF) : null;

/**
 * How long a Cancel transaction stays valid. The validator pays the payee as
 * of the validity END, so a short window keeps the payer's refund close to
 * what the preview shows.
 */
export const CANCEL_TTL_MS = 5 * 60_000;

// shortcut: both constants were measured on the 11 Dec preprod withdraw
// (fee output 1.15508 ADA, network fee 0.44092 ADA); use a min-UTxO helper
// from drip-off-chain instead if it exports one.
/** A payout output (address + 32-byte inline datum) must hold this much ADA; the builder tops up a smaller one. */
export const FEE_OUTPUT_MIN = 1_160_000n;
export const NETWORK_FEE_ESTIMATE = 450_000n;

/** ADA the transaction builder adds so that a payout output holds the ledger minimum. */
const topUp = (payout: bigint) => (payout > 0n && payout < FEE_OUTPUT_MIN ? FEE_OUTPUT_MIN - payout : 0n);

/**
 * A Cancel at `at`, as the payer's wallet sees it: the validator's split (its
 * `fee` includes the fee held from earlier withdrawals), the min-ADA top-ups
 * of the payee and fee outputs (paid by the payer), and the network fee.
 */
export function cancelPreview(d: StreamDatum, at: number) {
  const split = cancelSplit(d, at);
  const topUps = topUp(split.payeeShare) + topUp(split.fee);
  return { ...split, topUps, payerNet: split.payerRefund + d.deposit - topUps - NETWORK_FEE_ESTIMATE };
}

/**
 * What a withdrawal of `amount` adds to the payee's wallet. A partial withdraw
 * leaves its fee in the stream (no fee output); the last one closes the stream
 * and pays the whole fee output, topped up to the ledger minimum by the payee.
 */
export function withdrawNet(d: StreamDatum, amount: bigint): bigint {
  const last = d.withdrawn + amount >= d.total;
  return amount - withdrawFee(d, amount) - (last ? topUp(feeOf(d.feeBps, d.total)) : 0n) - NETWORK_FEE_ESTIMATE;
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

async function koios<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${KOIOS_URL}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Koios (the preprod indexer) answered HTTP ${res.status} for ${path}`);
  return res.json() as Promise<T>;
}

/**
 * Every live stream on preprod. One query on the validator's payment
 * credential finds streams at any stake address. Only UTxOs holding exactly
 * one stream NFT and a well-formed datum count (`toStreamUtxo`): anyone can
 * send junk to the script address, but only the validator mints the NFT.
 */
export async function listStreams(): Promise<Stream[]> {
  if (!STREAM_POLICY) return [];
  const rows = await koios<KoiosUtxo[]>("credential_utxos", { _payment_credentials: [STREAM_POLICY], _extended: true });
  return rows
    .flatMap((r) => toStreamUtxo(koiosToUtxo(r), STREAM_POLICY, NETWORK_ID) ?? [])
    .sort((a, b) => b.datum.start - a.datum.start);
}

/** The chain's "now" (latest block time, POSIX ms): validity bounds start from it, not the local clock. */
export async function chainNow(): Promise<number> {
  const [tip] = await koios<{ block_time: number }[]>("tip");
  return tip.block_time * 1000;
}

/**
 * What a Cancel pays if signed now. The validity end is the latest block's time + CANCEL_TTL_MS (not the local
 * clock, which runs ahead of the chain); the dialog shows these amounts and the transaction is built with the same
 * `validUntil`, so the payee and fee outputs equal the preview to the lovelace.
 */
export async function cancelQuote(d: StreamDatum) {
  const validUntil = (await chainNow()) + CANCEL_TTL_MS;
  return { validUntil, ...cancelPreview(d, validUntil) };
}

export type SettingsView = SettingsState & {
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity end and its apply. */
  applyDelay: number;
  address: string;
};

/** The current protocol Settings, or null before deployment / when not found. */
export async function readSettings(): Promise<SettingsView | null> {
  if (!DEPLOYMENT || !SETTINGS_REF) return null;
  const utxo = await findSettingsUtxo(provider, SETTINGS_REF);
  if (!utxo?.output.plutusData) return null;
  const { authKeyHash, applyDelay } = DEPLOYMENT;
  return { ...decodeSettings(utxo.output.plutusData, NETWORK_ID).state, authKeyHash, applyDelay, address: SETTINGS_REF.address };
}

// ---------------------------------------------------------------- transactions

/**
 * The wallet as the builder should see it: CIP-30 UTxO lists without the
 * UTxOs Koios reports as spent. Lace can list a UTxO its own last transaction
 * spent for a minute or so; Mesh then picked it as collateral and the node
 * refused the Cancel (InsufficientCollateral, 11 Dec preprod).
 */
export function withoutSpent(api: TxWallet): TxWallet {
  const live = async (hexes: string[] | null | undefined) => {
    if (!hexes?.length) return hexes;
    const refs = hexes.map((h) => {
      const input = deserializeTxUnspentOutput(h).input();
      return `${input.transactionId()}#${input.index()}`;
    });
    const rows = await koios<{ tx_hash: string; tx_index: number; is_spent: boolean }[]>("utxo_info", { _utxo_refs: refs });
    const spent = new Set(rows.filter((r) => r.is_spent).map((r) => `${r.tx_hash}#${r.tx_index}`));
    return hexes.filter((_, i) => !spent.has(refs[i]));
  };
  return new Proxy(api, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "getUtxos" || key === "getCollateral") return async () => live(await value.call(target));
      return value.bind(target);
    },
  });
}

/** The connected wallet as the builders need it. */
export type Signer = {
  api: TxWallet;
  address: string;
  credential: { kind: "key" | "script"; hash: string };
};

export type CreateInput = { payeeAddress: string; total: bigint; start: number; end: number };

function deployed() {
  if (!DEPLOYMENT || !SETTINGS_REF) throw new Error("Drip is not deployed on Preprod yet: transactions are disabled.");
  return { deployment: DEPLOYMENT, ref: SETTINGS_REF };
}

export async function buildCreate(wallet: Signer, input: CreateInput): Promise<BuiltTx> {
  const { ref } = deployed();
  const settingsUtxo = await findSettingsUtxo(provider, ref);
  if (!settingsUtxo?.output.plutusData) throw new Error("The protocol Settings UTxO was not found on Preprod.");
  const { state } = decodeSettings(settingsUtxo.output.plutusData, NETWORK_ID);
  if (state.paused) throw new Error("The protocol is paused: new streams cannot be created right now.");

  const builder = newBuilder();
  // The seed makes the stream id unique; like the CLI, take an ADA-only wallet UTxO.
  const payer = withoutSpent(wallet.api);
  const utxos = (await builder.readPayer(payer)).utxos.map(toMeshUtxo);
  const seedUtxo = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
  if (!seedUtxo) throw new Error("Your wallet has no UTxOs on Preprod. Get test ADA from the faucet first.");

  const { payee, payeeAddress } = payeeOf(input.payeeAddress);
  const { parts } = createStreamParts({
    settings: ref,
    settingsUtxo,
    fee: state,
    seedUtxo,
    terms: {
      payer: wallet.credential,
      payerAddress: wallet.address,
      payee,
      payeeAddress,
      total: input.total,
      start: input.start,
      end: input.end,
    },
    networkId: NETWORK_ID,
  });
  return builder.build(parts, { payer });
}

/** The payee's credential is the payment part of the address the payer typed. */
function payeeOf(address: string) {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (!pubKeyHash && !scriptHash) throw new Error("The payee address has no payment credential.");
  return {
    payee: scriptHash ? ({ kind: "script", hash: scriptHash } as const) : ({ kind: "key", hash: pubKeyHash } as const),
    payeeAddress: address,
  };
}

export async function buildWithdraw(wallet: Signer, stream: Stream, amount: bigint, validFrom: number): Promise<BuiltTx> {
  const { ref } = deployed();
  return newBuilder().build(withdrawParts({ settings: ref, stream, amount, validFrom }), { payer: withoutSpent(wallet.api) });
}

export async function buildCancel(wallet: Signer, stream: Stream, validUntil: number): Promise<BuiltTx> {
  const { ref } = deployed();
  return newBuilder().build(cancelParts({ settings: ref, stream, validUntil }), { payer: withoutSpent(wallet.api) });
}

// ---------------------------------------------------------------- settings (admin)

function settingsClient(wallet: Signer) {
  const { deployment } = deployed();
  return new ProtocolSettings({ provider, wallet: withoutSpent(wallet.api), network: NETWORK, deployment });
}

export async function buildPropose(wallet: Signer, value: StreamSettingsValue): Promise<BuiltTx> {
  return (await settingsClient(wallet).propose(value, await chainNow())).built;
}

export async function buildApply(wallet: Signer): Promise<BuiltTx> {
  return settingsClient(wallet).apply(await chainNow());
}
