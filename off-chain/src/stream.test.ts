import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { deserializeAddress, serializeData } from "@meshsdk/core";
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
  withdrawFee,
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

  it.each(vectors.streamValue)("streamValue holds $value at withdrawn $withdrawn", (v: any) => {
    const d = { ...datum, total: BigInt(v.total), withdrawn: BigInt(v.withdrawn), feeBps: v.feeBps, deposit: 0n };
    expect(streamValue(d, "aa", "bb").lovelace).toBe(BigInt(v.value));
  });

  it.each(vectors.cancel)("cancelSplit at $now with $withdrawn withdrawn", (v: any) => {
    const d = { ...datum, total: BigInt(v.total), start: v.start, end: v.end, withdrawn: BigInt(v.withdrawn), feeBps: v.feeBps };
    const s = cancelSplit(d, v.now);
    expect([s.payeeShare, s.fee, s.payerRefund]).toEqual([BigInt(v.payeeShare), BigInt(v.fee), BigInt(v.payerRefund)]);
  });
});

const KEY = (b: string) => b.repeat(28);
const PAYER = "addr_test1qqre5vfagave948ag6z7f5myv2ff9ls47zz259u6satca9r9r6wkrwldmm4s6hcy7x3wvz3z04tldrsxxxlyxlcs5nxqwdf7ts";
const PAYEE = "addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdmc4z5svz743cena5fdpr8epxkcysskskgkg6t4yzg0jcqt3cfja";
const T0 = 1_700_000_000_000;

const datum: StreamDatum = {
  payer: { kind: "key", hash: KEY("01") },
  payerAddress: PAYER,
  payee: { kind: "key", hash: deserializeAddress(PAYEE).pubKeyHash },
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

  it("cancel split conserves the stream: it pays out the held fee too", () => {
    const d = { ...datum, withdrawn: 100_000_000n };
    const s = cancelSplit(d, T0 + 400_000);
    expect(s.due).toBe(300_000_000n);
    expect(s.fee).toBe(2_000_000n); // fee on 400 ADA: 0.5 held + 1.5 on due
    expect(s.payeeShare).toBe(298_500_000n);
    const held = feeOf(d.feeBps, d.withdrawn);
    expect(s.payeeShare + s.fee + s.payerRefund + d.withdrawn).toBe(d.total + held);
  });

  it("withdrawFee is on the cumulative amount: split withdrawals cannot dodge it", () => {
    const d = { ...datum, withdrawn: 199n };
    expect(feeOf(50, 199n)).toBe(0n);
    expect(withdrawFee(d, 199n)).toBe(1n);
  });

  it("stream value holds deposit + remaining + held fee + NFT", () => {
    expect(streamValue({ ...datum, withdrawn: 100_000_000n }, "aa", "bb")).toEqual({
      lovelace: 2_000_000n + 900_000_000n + 500_000n,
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

  const outputsOf = (parts: unknown[]) =>
    (parts.flat(5) as any[]).filter((p) => p && p.kind === "output").map((p) => p.output);

  it("a partial withdraw pays no fee output: the fee stays in the stream", () => {
    const stream = { utxo: utxo(scriptAddr, []), datum, streamId: "cd".repeat(32) };
    const outs = outputsOf(withdrawParts({ settings, stream, amount: 100_000_000n, validFrom: T0 + 250_000 }));
    expect(outs).toHaveLength(1);
    expect(outs[0].address).toBe(scriptAddr);
    expect(BigInt(outs[0].amount.coin)).toBe(2_000_000n + 900_000_000n + 500_000n);
  });

  it("the final withdraw pays the whole fee once and a min-ADA deposit refund", () => {
    const d = { ...datum, withdrawn: 400_000_000n, deposit: 1n };
    const stream = { utxo: utxo(scriptAddr, []), datum: d, streamId: "cd".repeat(32) };
    const outs = outputsOf(withdrawParts({ settings, stream, amount: 600_000_000n, validFrom: T0 + 1_000_000 }));
    const coins = outs.map((o) => BigInt(o.amount.coin));
    expect(coins).toContain(5_000_000n); // fee on 1,000 ADA
    expect(coins.some((c) => c > 1_000_000n && c < 5_000_000n)).toBe(true); // 1 lovelace raised to min-ADA
  });

  it("create refuses a script payee address and a key payee's foreign address", () => {
    const base = {
      settings,
      settingsUtxo: utxo(PAYER, [], "d87980"),
      seedUtxo: utxo(PAYER, []),
      networkId: 0 as const,
      fee: { feeBps: 0, feeAddress: PAYER },
    };
    expect(() =>
      createStreamParts({ ...base, terms: { ...datum, deposit: undefined, payee: { kind: "script", hash: KEY("22") }, payeeAddress: scriptAddr } }),
    ).toThrow(/key address/);
    expect(() => createStreamParts({ ...base, terms: { ...datum, deposit: undefined, payeeAddress: PAYER } })).toThrow(
      /payee key/,
    );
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
