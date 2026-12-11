import {
  applyParamsToScript,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  minCoin,
  mint,
  output,
  type OutputPart,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  spend,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  authorizationParts,
  type Credential,
  credentialToData,
  type ScriptAuthorizer,
  vestedQuantity,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Drip off-chain bindings: datum codec, the stream math (mirrors
// on-chain/lib/drip/stream.ak) and one Mesh `TxBuilder` parts function per
// action, in the style of @contracts-library/meshjs, so a stream action can be
// combined with library parts (authorizationParts, smart wallet
// walletSpendParts) in ONE transaction:
//
//   const builder = new TxBuilder({ network, provider });
//   const built = await builder.build(withdrawParts({ ... }), { payer: wallet });
//
// No Node-only imports: safe for a browser frontend. The validator is bundled
// at build time from ../blueprint/plutus.json (scripts/bundle-blueprint.mjs).

/** Plutus language version of the on-chain validators. */
export const LANGUAGE_VERSION = "V3" as const;

/** Hard cap on the fee, as on-chain (`drip/types.max_fee_bps`). */
export const MAX_FEE_BPS = 100;

/** `coinsPerUtxoSize` used to size ada payouts up to min-ADA (Conway value). */
export const COINS_PER_UTXO_SIZE = 4310;

// ------------------------------------------------------------ blueprint ----

/** The parts of a CIP-57 blueprint this module reads. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** A validator's compiled code by its `<validator>.<purpose>` title suffix. */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The unparameterised `stream` validator from the bundled blueprint. */
export function streamValidatorCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(`just build-on-chain`), then the off-chain one.",
    );
  }
  return findValidator(bundledBlueprint, "stream.spend");
}

// ------------------------------------------------------------- settings ----

/**
 * The Settings instance a stream script is bound to: the settings NFT (policy
 * id + hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/**
 * Reads chain state and submits. Every Mesh provider (Blockfrost, Koios,
 * Yaci, ...) is both. Give a MeshWallet the same provider object: its UTxO
 * reads are cached for 10 s and a submit clears that cache.
 */
export type StreamProvider = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

// --------------------------------------------------------------- script ----

/** The stream multivalidator applied to its Settings instance. */
export function streamScript(settings: Pick<SettingsRef, "policyId" | "tokenName">): PlutusScript {
  return {
    code: applyParamsToScript(streamValidatorCode(), [settings.policyId, settings.tokenName]),
    version: LANGUAGE_VERSION,
  };
}

/** The stream NFT policy id, which is also the spend script hash. */
export function streamPolicyId(settings: Pick<SettingsRef, "policyId" | "tokenName">): string {
  const script = streamScript(settings);
  return resolveScriptHash(script.code, script.version);
}

/**
 * The address streams are locked at. Without `stakeKeyHash` it is the
 * enterprise script address every stream shares (what `findStreams` scans by
 * default); with it, the locked ada keeps earning that key's staking rewards.
 */
export function streamAddress(
  settings: Pick<SettingsRef, "policyId" | "tokenName">,
  networkId: number,
  stakeKeyHash?: string,
): string {
  return serializePlutusScript(streamScript(settings), stakeKeyHash, networkId).address;
}

// ---------------------------------------------------------------- datum ----

/** The decoded stream datum (`drip/types.StreamDatum`). Times are POSIX ms. */
export type StreamDatum = {
  payer: Credential;
  payerAddress: string;
  payee: Credential;
  payeeAddress: string;
  /** "" for ada. */
  assetPolicy: string;
  /** Hex asset name; "" for ada. */
  assetName: string;
  total: bigint;
  start: number;
  end: number;
  withdrawn: bigint;
  deposit: bigint;
  feeBps: number;
  feeAddress: string;
};

export function streamDatumToData(d: StreamDatum): Data {
  return mConStr0([
    credentialToData(d.payer),
    addressToData(d.payerAddress),
    credentialToData(d.payee),
    addressToData(d.payeeAddress),
    d.assetPolicy,
    d.assetName,
    d.total,
    d.start,
    d.end,
    d.withdrawn,
    d.deposit,
    d.feeBps,
    addressToData(d.feeAddress),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function asInt(v: PlutusJson | undefined): bigint {
  if (v?.int === undefined) throw new Error("expected an integer in the stream datum");
  return BigInt(v.int);
}

function asBytes(v: PlutusJson | undefined): string {
  if (v?.bytes === undefined) throw new Error("expected bytes in the stream datum");
  return v.bytes;
}

function asCredential(v: PlutusJson | undefined): Credential {
  const hash = asBytes(v?.fields?.[0]);
  const index = Number(v?.constructor);
  if (typeof v?.constructor !== "number" && typeof v?.constructor !== "bigint") {
    throw new Error("expected a credential in the stream datum");
  }
  return index === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

function asAddress(v: PlutusJson | undefined, networkId: number): string {
  // biome-ignore lint: Mesh's address JSON type is structural
  return serializeAddressObj(v as any, networkId);
}

/** Decode a stream UTxO's inline datum (CBOR hex). Throws if it is not one. */
export function decodeStreamDatum(datumCbor: string, networkId: number): StreamDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const f = json.fields ?? [];
  if (Number(json.constructor) !== 0 || f.length !== 13) {
    throw new Error("not a stream datum");
  }
  return {
    payer: asCredential(f[0]),
    payerAddress: asAddress(f[1], networkId),
    payee: asCredential(f[2]),
    payeeAddress: asAddress(f[3], networkId),
    assetPolicy: asBytes(f[4]),
    assetName: asBytes(f[5]),
    total: asInt(f[6]),
    start: Number(asInt(f[7])),
    end: Number(asInt(f[8])),
    withdrawn: asInt(f[9]),
    deposit: asInt(f[10]),
    feeBps: Number(asInt(f[11])),
    feeAddress: asAddress(f[12], networkId),
  };
}

// ----------------------------------------------------------------- math ----

/**
 * What the payee has earned by `nowMs`: the library's `vestedQuantity`, the
 * same curve as on-chain `vested_quantity` (floored, never above `total`,
 * non-decreasing). Checked against spec/test-vectors.json.
 */
export function earnedAt(total: bigint, start: number, end: number, nowMs: number): bigint {
  return vestedQuantity(total, start, end, nowMs);
}

/** What the payee can withdraw at `nowMs` (before `withdrawFee`). */
export function withdrawable(d: StreamDatum, nowMs: number): bigint {
  const due = earnedAt(d.total, d.start, d.end, nowMs) - d.withdrawn;
  return due > 0n ? due : 0n;
}

/**
 * The fee on the first `amount` units paid out in total (floor), as on-chain
 * `fee_of`. Always taken on the cumulative amount: it stays inside the stream
 * UTxO and is paid once, when the stream closes.
 */
export function feeOf(feeBps: number, amount: bigint): bigint {
  return (amount * BigInt(feeBps)) / 10_000n;
}

/** The fee a withdraw of `amount` charges the payee: it gets `amount - withdrawFee`. */
export function withdrawFee(d: StreamDatum, amount: bigint): bigint {
  return feeOf(d.feeBps, d.withdrawn + amount) - feeOf(d.feeBps, d.withdrawn);
}

/**
 * How a cancel at `nowMs` splits the stream (on-chain `cancel_split`): the
 * payee gets `payeeShare` (`due` minus the fee on it), the fee address the
 * whole `fee` (held from earlier withdrawals plus the fee on `due`), the
 * payer `payerRefund` of the asset plus the deposit.
 */
export function cancelSplit(
  d: StreamDatum,
  nowMs: number,
): { due: bigint; fee: bigint; payeeShare: bigint; payerRefund: bigint } {
  const due = withdrawable(d, nowMs);
  const fee = feeOf(d.feeBps, d.withdrawn + due);
  return { due, fee, payeeShare: due - withdrawFee(d, due), payerRefund: d.total - d.withdrawn - due };
}

/**
 * The stream id (= NFT name): blake2b-256 of the seed output reference's
 * Plutus-data CBOR, as on-chain `stream_id`.
 */
export function streamIdOf(seed: { txHash: string; outputIndex: number }): string {
  return resolveDataHash(mConStr0([seed.txHash, seed.outputIndex]));
}

// ------------------------------------------------------------ redeemers ----

const createRedeemer = (seed: { txHash: string; outputIndex: number }): Data =>
  mConStr0([mConStr0([seed.txHash, seed.outputIndex])]);
const burnRedeemer = (): Data => mConStr1([]);
const withdrawRedeemer = (amount: bigint): Data => mConStr0([amount]);
const cancelRedeemer = (): Data => mConStr1([]);

// ---------------------------------------------------------------- utxos ----

/** A live stream: its UTxO, decoded datum and id. */
export type StreamUtxo = { utxo: UTxO; datum: StreamDatum; streamId: string };

/** Read a UTxO as a stream of `policyId`, or undefined if it is not one. */
export function toStreamUtxo(
  utxo: UTxO,
  policyId: string,
  networkId: number,
): StreamUtxo | undefined {
  const nfts = utxo.output.amount.filter(
    (a) => a.unit.startsWith(policyId) && a.unit.length > 56,
  );
  if (nfts.length !== 1 || nfts[0]!.quantity !== "1" || !utxo.output.plutusData) {
    return undefined;
  }
  try {
    return {
      utxo,
      datum: decodeStreamDatum(utxo.output.plutusData, networkId),
      streamId: nfts[0]!.unit.slice(56),
    };
  } catch {
    return undefined;
  }
}

/**
 * Every live stream at the shared stream address (plus the addresses staked
 * to `stakeKeyHashes`). Filter by `datum.payee` / `datum.payer` for a
 * payee or payer view.
 */
export async function findStreams(
  fetcher: IFetcher,
  settings: SettingsRef,
  networkId: number,
  stakeKeyHashes: string[] = [],
): Promise<StreamUtxo[]> {
  const policyId = streamPolicyId(settings);
  const addresses = [
    streamAddress(settings, networkId),
    ...stakeKeyHashes.map((h) => streamAddress(settings, networkId, h)),
  ];
  const found: StreamUtxo[] = [];
  for (const address of addresses) {
    for (const utxo of await fetcher.fetchAddressUTxOs(address)) {
      const stream = toStreamUtxo(utxo, policyId, networkId);
      if (stream) found.push(stream);
    }
  }
  return found;
}

// ---------------------------------------------------------------- parts ----

function unitOf(d: Pick<StreamDatum, "assetPolicy" | "assetName">): string {
  return d.assetPolicy === "" ? "lovelace" : d.assetPolicy + d.assetName;
}

/**
 * The exact value of a live stream UTxO (on-chain `expected_value`): the
 * unpaid rest plus the fee held on what was withdrawn, the deposit, the NFT.
 */
export function streamValue(d: StreamDatum, policyId: string, streamId: string): Record<string, bigint> {
  const remaining = d.total - d.withdrawn + feeOf(d.feeBps, d.withdrawn);
  const value: Record<string, bigint> = { lovelace: d.deposit, [policyId + streamId]: 1n };
  if (d.assetPolicy === "") value.lovelace = d.deposit + remaining;
  else value[unitOf(d)] = remaining;
  return value;
}

/**
 * `amount` of the stream's asset to `address`, tagged with inline datum
 * `streamId`. Ada payouts below min-ADA are raised to it (the payout check
 * is ">="); token payouts get min-ADA added by the builder.
 */
function payout(address: string, d: StreamDatum, amount: bigint, streamId: string): OutputPart {
  if (d.assetPolicy !== "") {
    return output({ address, value: { [unitOf(d)]: amount }, datum: { type: "inline", data: streamId } });
  }
  return adaPayout(address, amount, streamId);
}

/** `lovelace` to `address`, tagged, raised to min-ADA when below it. */
function adaPayout(address: string, lovelace: bigint, streamId: string): OutputPart {
  const datum = { type: "inline" as const, data: streamId };
  const floor = minCoin(output({ address, value: {}, datum }), {
    coinsPerUtxoSize: COINS_PER_UTXO_SIZE,
  });
  return output({ address, value: { lovelace: lovelace > floor ? lovelace : floor }, datum });
}

/**
 * The smallest deposit that keeps the stream UTxO above min-ADA until its
 * last unit is withdrawn: min-ADA of the output with its NFT, its datum (at
 * the largest `withdrawn`) and, for a token, the token, plus a 0.1 ADA margin.
 */
export function minStreamDeposit(
  d: StreamDatum,
  address: string,
  policyId: string,
  streamId: string,
): bigint {
  const last = { ...d, withdrawn: d.total - 1n, deposit: d.total };
  const value: Record<string, bigint> = { [policyId + streamId]: 1n };
  if (d.assetPolicy !== "") value[unitOf(d)] = d.total;
  const floor = minCoin(
    output({ address, value, datum: { type: "inline", data: streamDatumToData(last) } }),
    { coinsPerUtxoSize: COINS_PER_UTXO_SIZE },
  );
  return floor + 100_000n;
}

/** The stream terms a payer chooses; fee terms come from Settings. */
export type StreamTerms = {
  payer: Credential;
  payerAddress: string;
  payee: Credential;
  payeeAddress: string;
  /** Default "" (ada). */
  assetPolicy?: string;
  /** Hex asset name. Default "". */
  assetName?: string;
  total: bigint;
  start: number;
  end: number;
  /** Default (and minimum): `minStreamDeposit`, about 2.8 ADA. */
  deposit?: bigint;
};

export type CreateStreamParams = {
  settings: SettingsRef;
  /** The Settings UTxO (reference input): pause flag and fee terms. */
  settingsUtxo: UTxO;
  /** The current settings value (see `ProtocolSettings.read`). */
  fee: { feeBps: number; feeAddress: string };
  /** A key-locked UTxO the transaction spends: makes the stream id unique. */
  seedUtxo: UTxO;
  terms: StreamTerms;
  networkId: number;
  /** Lock at the script address staked to this key (see `streamAddress`). */
  stakeKeyHash?: string;
};

/**
 * Create: mint the stream NFT and lock `total` (+ deposit) at the stream
 * address. Fails on-chain while the protocol is paused.
 */
export function createStreamParts(p: CreateStreamParams): {
  parts: PartEntry[];
  streamId: string;
  address: string;
  datum: StreamDatum;
} {
  const t = p.terms;
  const datum: StreamDatum = {
    ...t,
    assetPolicy: t.assetPolicy ?? "",
    assetName: t.assetName ?? "",
    withdrawn: 0n,
    deposit: 0n,
    feeBps: p.fee.feeBps,
    feeAddress: p.fee.feeAddress,
  };
  const script = streamScript(p.settings);
  const policyId = resolveScriptHash(script.code, script.version);
  const streamId = streamIdOf(p.seedUtxo.input);
  const address = streamAddress(p.settings, p.networkId, p.stakeKeyHash);
  const minDeposit = minStreamDeposit(datum, address, policyId, streamId);
  datum.deposit = t.deposit ?? minDeposit;
  if (datum.deposit < minDeposit) {
    throw new Error(`deposit must be >= ${minDeposit} lovelace (min-ADA of the stream UTxO)`);
  }
  if (!(datum.total > 0n)) throw new Error("total must be > 0");
  if (!(datum.start < datum.end)) throw new Error("start must be before end");
  if (datum.deposit < 0n) throw new Error("deposit must be >= 0");
  if (datum.feeBps < 0 || datum.feeBps > MAX_FEE_BPS) throw new Error(`fee must be 0..${MAX_FEE_BPS} bps`);
  if (datum.assetPolicy === "" && datum.assetName !== "") throw new Error("ada has no asset name");
  // A cancel pays the payee with an inline datum: a script address (e.g. a
  // smart wallet, which only spends UTxOs holding its NFT) could lock it.
  if (deserializeAddress(datum.payeeAddress).scriptHash !== "") {
    throw new Error("payeeAddress must be a key address: a script payee address could lock the payee's cancel share");
  }
  if (datum.payee.kind === "key" && deserializeAddress(datum.payeeAddress).pubKeyHash !== datum.payee.hash) {
    throw new Error("payeeAddress must belong to the payee key (on-chain rule)");
  }

  return {
    parts: [
      spend.pubKey({ utxo: p.seedUtxo, label: "seed" }),
      mint.plutus({
        script,
        redeemer: { data: createRedeemer(p.seedUtxo.input) },
        assets: { [streamId]: 1n },
      }),
      output({
        address,
        value: streamValue(datum, policyId, streamId),
        datum: { type: "inline", data: streamDatumToData(datum) },
        label: "stream",
      }),
      referenceInput({ utxo: p.settingsUtxo, label: "settings" }),
    ],
    streamId,
    address,
    datum,
  };
}

export type WithdrawParams = {
  settings: SettingsRef;
  stream: StreamUtxo;
  /** Amount to take, fee included: `0 < amount <= withdrawable(datum, validFrom)`. */
  amount: bigint;
  /**
   * POSIX ms the transaction is valid from: the on-chain "now". The builder
   * rounds it up to a slot start, which only earns more. Use the chain tip
   * time (`chainTime`), not the local clock.
   */
  validFrom: number;
  /** Only for a script payee: how to invoke its withdraw-0 (library `ScriptAuthorizer`). */
  payeeAuthorizer?: ScriptAuthorizer;
};

/**
 * Withdraw: the payee takes `amount - withdrawFee(datum, amount)`; the stream
 * continues with `withdrawn += amount` and keeps the fee, or, fully paid, its
 * NFT is burned, the whole fee goes to the fee address and the deposit back
 * to the payer. The payee's money goes to the builder's change address.
 */
export function withdrawParts(p: WithdrawParams): PartEntry[] {
  const { datum: d, streamId, utxo } = p.stream;
  const available = withdrawable(d, p.validFrom);
  if (p.amount <= 0n || p.amount > available) {
    throw new Error(`amount must be in 1..${available} at ${new Date(p.validFrom).toISOString()}`);
  }
  const script = streamScript(p.settings);
  const policyId = resolveScriptHash(script.code, script.version);
  const withdrawn = d.withdrawn + p.amount;
  const next: StreamDatum = { ...d, withdrawn };
  const finished = withdrawn >= d.total;
  return [
    spend.plutus({
      utxo,
      script,
      redeemer: { data: withdrawRedeemer(p.amount) },
      label: "stream",
    }),
    finished
      ? [
          mint.plutus({ script, redeemer: { data: burnRedeemer() }, assets: { [streamId]: -1n } }),
          d.deposit > 0n && adaPayout(d.payerAddress, d.deposit, streamId),
          feeOf(d.feeBps, d.total) > 0n && payout(d.feeAddress, d, feeOf(d.feeBps, d.total), streamId),
        ]
      : output({
          address: utxo.output.address,
          value: streamValue(next, policyId, streamId),
          datum: { type: "inline", data: streamDatumToData(next) },
          label: "stream",
        }),
    authorizationParts(d.payee, p.payeeAuthorizer),
    validity({ from: p.validFrom }),
  ];
}

export type CancelParams = {
  settings: SettingsRef;
  stream: StreamUtxo;
  /**
   * POSIX ms the transaction is valid until: the on-chain "now" for the split
   * (the payee is paid what it has earned by then, so the payer pays for the
   * time the transaction may take to land). Must be after the chain tip.
   */
  validUntil: number;
  /** Only for a script payer: how to invoke its withdraw-0 (library `ScriptAuthorizer`). */
  payerAuthorizer?: ScriptAuthorizer;
};

/**
 * Cancel: burn the stream NFT, pay the payee everything earned by
 * `validUntil` (minus the fee on it) and the fee address the whole fee. The rest and the
 * deposit go to the builder's change address (or wherever extra parts send
 * them, e.g. a smart wallet deposit).
 */
export function cancelParts(p: CancelParams): PartEntry[] {
  const { datum: d, streamId, utxo } = p.stream;
  const { fee, payeeShare } = cancelSplit(d, p.validUntil);
  const script = streamScript(p.settings);
  return [
    spend.plutus({ utxo, script, redeemer: { data: cancelRedeemer() }, label: "stream" }),
    mint.plutus({ script, redeemer: { data: burnRedeemer() }, assets: { [streamId]: -1n } }),
    payeeShare > 0n && payout(d.payeeAddress, d, payeeShare, streamId),
    fee > 0n && payout(d.feeAddress, d, fee, streamId),
    authorizationParts(d.payer, p.payerAuthorizer),
    validity({ until: p.validUntil }),
  ];
}
