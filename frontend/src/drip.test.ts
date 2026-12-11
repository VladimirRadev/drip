import { describe, expect, it } from "vitest";
import { mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";
import { cancelQuote, decodeStreamDatum, earnedAt, feeOf, toStream, withdrawableAt, type KoiosUtxo } from "./drip";

const PAYER = "addr_test1qqre5vfagave948ag6z7f5myv2ff9ls47zz259u6satca9r9r6wkrwldmm4s6hcy7x3wvz3z04tldrsxxxlyxlcs5nxqwdf7ts";
const PAYEE = "addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdmc4z5svz743cena5fdpr8epxkcysskskgkg6t4yzg0jcqt3cfja";
// Enterprise (no stake part) script address, to cover the other address shapes.
const FEE = "addr_test1wpnlxv2xv9a9ucvnvzqakwepzl9ltx7jzgm53av2e9ncv4sysemm8";
const PAYER_PKH = "079a313d475992d4fd4685e4d364629292fe15f084aa179a87578e94";
const PAYEE_PKH = "efe75f21e0380f3c3fcd0f35fb5d443c8c672e71fa2e3751723f7361";
const POLICY = "ab".repeat(28);
const ID = "cd".repeat(32);

// The on-chain StreamDatum layout (on-chain/lib/drip/types.ak), field by field.
function datumCbor(o: { withdrawn?: bigint; fields?: unknown[]; start?: number; end?: number } = {}) {
  const fields = o.fields ?? [
    mConStr0([PAYER_PKH]),
    addressToData(PAYER),
    mConStr0([PAYEE_PKH]),
    addressToData(PAYEE),
    "",
    "",
    100_000_000n,
    BigInt(o.start ?? 1_000_000),
    BigInt(o.end ?? 2_000_000),
    o.withdrawn ?? 10_000_000n,
    2_000_000n,
    25n,
    addressToData(FEE),
  ];
  return serializeData(mConStr0(fields as never[]), "Mesh");
}

describe("decodeStreamDatum", () => {
  it("decodes every field of the on-chain layout", () => {
    expect(decodeStreamDatum(datumCbor())).toEqual({
      payer: { kind: "key", hash: PAYER_PKH },
      payerAddress: PAYER,
      payee: { kind: "key", hash: PAYEE_PKH },
      payeeAddress: PAYEE,
      assetPolicy: "",
      assetName: "",
      total: 100_000_000n,
      start: 1_000_000,
      end: 2_000_000,
      withdrawn: 10_000_000n,
      deposit: 2_000_000n,
      feeBps: 25,
      feeAddress: FEE,
    });
  });

  it("decodes a script credential (smart-wallet payer)", () => {
    const f = [mConStr1([POLICY]), addressToData(PAYER), mConStr0([PAYEE_PKH]), addressToData(PAYEE), "", "", 5n, 1n, 2n, 0n, 0n, 0n, addressToData(FEE)];
    expect(decodeStreamDatum(datumCbor({ fields: f })).payer).toEqual({ kind: "script", hash: POLICY });
  });

  it("rejects another shape or a datum breaking its invariants", () => {
    expect(() => decodeStreamDatum(serializeData(mConStr0([1n, 2n]), "Mesh"))).toThrow("Not a Drip stream datum");
    expect(() => decodeStreamDatum(datumCbor({ start: 5, end: 5 }))).toThrow("invariants");
    expect(() => decodeStreamDatum(datumCbor({ withdrawn: 100_000_001n }))).toThrow("invariants");
  });
});

describe("toStream", () => {
  const row = (assets: KoiosUtxo["asset_list"], datum: string | null = datumCbor()): KoiosUtxo => ({
    tx_hash: "ee".repeat(32),
    tx_index: 1,
    address: FEE,
    value: "92000000",
    datum_hash: null,
    inline_datum: datum ? { bytes: datum } : null,
    asset_list: assets,
  });

  it("accepts a UTxO holding exactly one stream NFT and maps it to a Mesh UTxO", () => {
    const s = toStream(row([{ policy_id: POLICY, asset_name: ID, quantity: "1" }]), POLICY)!;
    expect(s.id).toBe(ID);
    expect(s.utxo.input).toEqual({ txHash: "ee".repeat(32), outputIndex: 1 });
    expect(s.utxo.output.amount).toEqual([
      { unit: "lovelace", quantity: "92000000" },
      { unit: POLICY + ID, quantity: "1" },
    ]);
  });

  it("ignores junk anyone can send to the script address", () => {
    expect(toStream(row([]), POLICY)).toBeNull(); // no NFT: a forged datum
    expect(toStream(row([{ policy_id: "00".repeat(28), asset_name: ID, quantity: "1" }]), POLICY)).toBeNull();
    expect(toStream(row([{ policy_id: POLICY, asset_name: ID, quantity: "1" }], serializeData(mConStr0([]), "Mesh")), POLICY)).toBeNull();
    expect(toStream(row([{ policy_id: POLICY, asset_name: ID, quantity: "1" }], null), POLICY)).toBeNull();
  });
});

describe("stream math", () => {
  it("earnedAt mirrors vested_quantity: 0 before, linear floor, total after", () => {
    expect(earnedAt(100n, 1000, 2000, 999)).toBe(0n);
    expect(earnedAt(100n, 1000, 2000, 1000)).toBe(0n);
    expect(earnedAt(100n, 1000, 2000, 1333)).toBe(33n);
    expect(earnedAt(100n, 1000, 2000, 2000)).toBe(100n);
    expect(earnedAt(100n, 1000, 2000, 9e12)).toBe(100n);
  });

  it("earnedAt never decreases and never exceeds total", () => {
    let last = 0n;
    for (let t = 900; t <= 2100; t += 7) {
      const e = earnedAt(1_000_003n, 1000, 2000, t);
      expect(e >= last && e <= 1_000_003n).toBe(true);
      last = e;
    }
  });

  it("fee is floored basis points", () => {
    expect(feeOf(10_000n, 25)).toBe(25n);
    expect(feeOf(399n, 25)).toBe(0n);
  });

  it("cancel splits the whole remaining amount between payee, fee and payer", () => {
    const d = decodeStreamDatum(datumCbor()); // 100 ADA over 1e6 ms, 10 withdrawn, 25 bps
    const q = cancelQuote(d, 1_500_000);
    expect(q.due).toBe(40_000_000n);
    expect(q.fee).toBe(100_000n);
    expect(q.toPayee).toBe(39_900_000n);
    expect(q.toPayer).toBe(50_000_000n);
    expect(q.toPayee + q.fee + q.toPayer).toBe(d.total - d.withdrawn);
    expect(withdrawableAt(d, 0)).toBe(0n); // withdrawn > earned never shows negative
  });
});
