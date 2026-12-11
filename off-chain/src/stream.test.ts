import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

// @ts-expect-error: plain ESM helper without types
import { aikenPath, vectorsHash } from "../../scripts/gen-vectors.mjs";
import {
  cancelParts,
  cancelSplit,
  createStreamParts,
  decodeStreamDatum,
  earnedAt,
  feeOf,
  hasBundledBlueprint,
  type SettingsRef,
  type StreamDatum,
  streamDatumToData,
  streamIdOf,
  streamAddress,
  streamPolicyId,
  streamValue,
  withdrawable,
  withdrawParts,
} from "./stream.js";

// Offline: the stream math against the shared vectors (the same file the Aiken
// tests check), the datum codec, and the parts the builders return.

const vectorsJson = readFileSync(resolve(__dirname, "../../spec/test-vectors.json"), "utf-8");
const vectors = JSON.parse(vectorsJson);

describe("shared test vectors (spec/test-vectors.json)", () => {
  it("the on-chain vectors module is generated from the current JSON", () => {
    const aiken = readFileSync(aikenPath, "utf-8");
    expect(aiken).toContain(`vectors-sha256: ${vectorsHash(vectorsJson)}`);
  });

  it.each(vectors.earned)("earnedAt($total, $start, $end, $now) = $earned", (v: any) => {
    expect(earnedAt(BigInt(v.total), v.start, v.end, v.now)).toBe(BigInt(v.earned));
  });

  it.each(vectors.streamId)("streamIdOf($txHash#$outputIndex)", (v: any) => {
    expect(streamIdOf({ txHash: v.txHash, outputIndex: v.outputIndex })).toBe(v.streamId);
  });

  it.each(vectors.fee)("feeOf($feeBps, $amount) = $fee", (v: any) => {
    expect(feeOf(v.feeBps, BigInt(v.amount))).toBe(BigInt(v.fee));
  });
});

const KEY = (b: string) => b.repeat(28);
const PAYER = "addr_test1qqre5vfagave948ag6z7f5myv2ff9ls47zz259u6satca9r9r6wkrwldmm4s6hcy7x3wvz3z04tldrsxxxlyxlcs5nxqwdf7ts";
const PAYEE = "addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdmc4z5svz743cena5fdpr8epxkcysskskgkg6t4yzg0jcqt3cfja";
const T0 = 1_700_000_000_000;

const datum: StreamDatum = {
  payer: { kind: "key", hash: KEY("01") },
  payerAddress: PAYER,
  payee: { kind: "key", hash: KEY("02") },
  payeeAddress: PAYEE,
  assetPolicy: "",
  assetName: "",
  total: 1_000_000_000n,
  start: T0,
  end: T0 + 1_000_000,
  withdrawn: 0n,
  deposit: 2_000_000n,
  feeBps: 50,
  feeAddress: PAYER,
};

describe("stream datum codec", () => {
  it("round-trips through CBOR", () => {
    const cbor = serializeData(streamDatumToData(datum), "Mesh");
    expect(decodeStreamDatum(cbor, 0)).toEqual(datum);
  });

  it("round-trips a script payee", () => {
    const d = { ...datum, payee: { kind: "script" as const, hash: KEY("02") } };
    expect(decodeStreamDatum(serializeData(streamDatumToData(d), "Mesh"), 0)).toEqual(d);
  });

  it("round-trips a token stream with large amounts", () => {
    const token = { ...datum, assetPolicy: KEY("77"), assetName: "5553444d", total: 45_000_000_000_000_000n, withdrawn: 12n };
    const cbor = serializeData(streamDatumToData(token), "Mesh");
    expect(decodeStreamDatum(cbor, 0)).toEqual(token);
  });

  it("rejects other data", () => {
    expect(() => decodeStreamDatum(serializeData(42, "Mesh"), 0)).toThrow();
  });
});

describe("stream math", () => {
  it("withdrawable is earned minus withdrawn, never negative", () => {
    const d = { ...datum, withdrawn: 300_000_000n };
    expect(withdrawable(d, T0 + 250_000)).toBe(0n);
    expect(withdrawable(d, T0 + 500_000)).toBe(200_000_000n);
  });

  it("cancel split conserves the stream", () => {
    const d = { ...datum, withdrawn: 100_000_000n };
    const s = cancelSplit(d, T0 + 400_000);
    expect(s.due).toBe(300_000_000n);
    expect(s.fee).toBe(1_500_000n);
    expect(s.payeeShare + s.fee + s.payerRefund + d.withdrawn).toBe(d.total);
  });

  it("stream value holds deposit + remaining + NFT", () => {
    expect(streamValue({ ...datum, withdrawn: 1n }, "aa", "bb")).toEqual({
      lovelace: 2_000_000n + 999_999_999n,
      aabb: 1n,
    });
  });
});

(hasBundledBlueprint() ? describe : describe.skip)("parts builders", () => {
  const settings: SettingsRef = { policyId: KEY("11"), tokenName: "73657474696e6773", address: PAYER };
  const policyId = streamPolicyId(settings);
  const scriptAddr = streamAddress(settings, 0);
  const utxo = (address: string, amount: { unit: string; quantity: string }[], plutusData?: string) => ({
    input: { txHash: "ab".repeat(32), outputIndex: 0 },
    output: { address, amount, plutusData },
  });

  it("create mints the NFT named after the seed and locks the exact value", () => {
    const seed = utxo(PAYER, [{ unit: "lovelace", quantity: "5000000000" }]);
    const { parts, streamId, datum: d } = createStreamParts({
      settings,
      settingsUtxo: utxo(PAYER, [{ unit: "lovelace", quantity: "2000000" }], "d87980"),
      fee: { feeBps: 50, feeAddress: PAYER },
      seedUtxo: seed,
      networkId: 0,
      terms: { ...datum, deposit: undefined },
    });
    expect(streamId).toBe(streamIdOf(seed.input));
    expect(d.withdrawn).toBe(0n);
    expect(d.deposit > 2_000_000n).toBe(true); // min-ADA of a stream UTxO with three addresses
    const json = JSON.stringify(parts, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(json).toContain(`"policyId":"${policyId}","assets":{"${streamId}":"1"}`);
  });

  it("create refuses a fee above the cap, an empty schedule and a deposit below min-ADA", () => {
    const base = {
      settings,
      settingsUtxo: utxo(PAYER, [], "d87980"),
      seedUtxo: utxo(PAYER, []),
      networkId: 0,
    };
    const terms = { ...datum, deposit: undefined };
    expect(() => createStreamParts({ ...base, fee: { feeBps: 101, feeAddress: PAYER }, terms })).toThrow(/fee/);
    expect(() =>
      createStreamParts({ ...base, fee: { feeBps: 0, feeAddress: PAYER }, terms: { ...terms, end: datum.start } }),
    ).toThrow(/start/);
    expect(() =>
      createStreamParts({ ...base, fee: { feeBps: 0, feeAddress: PAYER }, terms: { ...terms, deposit: 2_000_000n } }),
    ).toThrow(/deposit/);
  });

  it("withdraw refuses more than is withdrawable", () => {
    const stream = { utxo: utxo(scriptAddr, []), datum, streamId: "cd".repeat(32) };
    expect(() =>
      withdrawParts({ settings, stream, amount: 250_000_001n, validFrom: T0 + 250_000 }),
    ).toThrow(/amount/);
    expect(
      withdrawParts({ settings, stream, amount: 250_000_000n, validFrom: T0 + 250_000 }).length,
    ).toBeGreaterThan(0);
  });

  it("cancel needs an authorizer for a script payer", () => {
    const stream = {
      utxo: utxo(scriptAddr, []),
      datum: { ...datum, payer: { kind: "script" as const, hash: KEY("22") } },
      streamId: "cd".repeat(32),
    };
    expect(() => cancelParts({ settings, stream, validUntil: T0 + 1 })).toThrow(/authoriz/);
  });
});
