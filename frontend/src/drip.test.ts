import { toTxUnspentOutput } from "@meshsdk/core-cst";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Data, mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";
import { toStreamUtxo } from "drip-off-chain";
import { CANCEL_TTL_MS, cancelPreview, cancelQuote, cancelSplit, earnedAt, koiosToUtxo, NETWORK_ID, withoutSpent, withdrawNet, type KoiosUtxo } from "./drip";

const PAYER = "addr_test1qqre5vfagave948ag6z7f5myv2ff9ls47zz259u6satca9r9r6wkrwldmm4s6hcy7x3wvz3z04tldrsxxxlyxlcs5nxqwdf7ts";
const PAYEE = "addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdmc4z5svz743cena5fdpr8epxkcysskskgkg6t4yzg0jcqt3cfja";
const FEE = "addr_test1wpnlxv2xv9a9ucvnvzqakwepzl9ltx7jzgm53av2e9ncv4sysemm8"; // enterprise script address
const PAYER_PKH = "079a313d475992d4fd4685e4d364629292fe15f084aa179a87578e94";
const PAYEE_PKH = "efe75f21e0380f3c3fcd0f35fb5d443c8c672e71fa2e3751723f7361";
const POLICY = "ab".repeat(28);
const ID = "cd".repeat(32);

// Encoded here field by field from on-chain/lib/drip/types.ak StreamDatum, not
// with the package's encoder, so a layout drift between the two fails this test.
function datumCbor(payer: Data = mConStr0([PAYER_PKH]), withdrawn = 10_000_000n) {
  const fields = [
    payer,
    addressToData(PAYER),
    mConStr0([PAYEE_PKH]),
    addressToData(PAYEE),
    "",
    "",
    100_000_000n,
    1_000_000n,
    2_000_000n,
    withdrawn,
    2_000_000n,
    25n,
    addressToData(FEE),
  ];
  return serializeData(mConStr0(fields), "Mesh");
}

const row = (assets: KoiosUtxo["asset_list"], datum: string | null = datumCbor()): KoiosUtxo => ({
  tx_hash: "ee".repeat(32),
  tx_index: 1,
  address: FEE,
  value: "92000000",
  datum_hash: null,
  inline_datum: datum ? { bytes: datum } : null,
  asset_list: assets,
});
const NFT = [{ policy_id: POLICY, asset_name: ID, quantity: "1" }];
const read = (r: KoiosUtxo) => toStreamUtxo(koiosToUtxo(r), POLICY, NETWORK_ID);

describe("stream UTxOs from Koios", () => {
  it("decodes every datum field of a Koios row", () => {
    const s = read(row(NFT))!;
    expect(s.streamId).toBe(ID);
    expect(s.utxo.input).toEqual({ txHash: "ee".repeat(32), outputIndex: 1 });
    expect(s.utxo.output.amount).toEqual([
      { unit: "lovelace", quantity: "92000000" },
      { unit: POLICY + ID, quantity: "1" },
    ]);
    expect(s.datum).toEqual({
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

  it("decodes a script payer (smart wallet)", () => {
    expect(read(row(NFT, datumCbor(mConStr1([POLICY]))))!.datum.payer).toEqual({ kind: "script", hash: POLICY });
  });

  it("ignores junk anyone can send to the script address", () => {
    expect(read(row([]))).toBeUndefined(); // no NFT: a forged datum
    expect(read(row([{ policy_id: "00".repeat(28), asset_name: ID, quantity: "1" }]))).toBeUndefined();
    expect(read(row([...NFT, { policy_id: POLICY, asset_name: "ef".repeat(32), quantity: "1" }]))).toBeUndefined();
    expect(read(row(NFT, serializeData(mConStr0([1n, 2n]), "Mesh")))).toBeUndefined();
    expect(read(row(NFT, null))).toBeUndefined();
  });
});

describe("numbers the UI shows", () => {
  it("cancel preview splits exactly what is left: payee + fee + payer refund", () => {
    const d = read(row(NFT))!.datum; // 100 ADA over 1e6 ms, 10 withdrawn, 25 bps
    const q = cancelSplit(d, 1_500_000);
    // The fee is now the whole fee on 50 ADA paid out in total; 0.025 of it was held since the first 10 ADA.
    expect(q).toEqual({ due: 40_000_000n, fee: 125_000n, payeeShare: 39_900_000n, payerRefund: 50_000_000n });
    expect(q.payeeShare + q.fee + q.payerRefund).toBe(d.total - d.withdrawn + 25_000n);
  });

  it("the ticker never runs backwards and never passes the total", () => {
    let last = 0n;
    for (let t = 900_000; t <= 2_100_000; t += 7_777) {
      const e = earnedAt(1_000_003n, 1_000_000, 2_000_000, t);
      expect(e >= last && e <= 1_000_003n).toBe(true);
      last = e;
    }
  });

  it("withdraw estimate: partial withdraws pay no top-up, the last one pays the fee output's", () => {
    const d = { ...read(row(NFT))!.datum, feeBps: 50 }; // 100 ADA, 10 withdrawn
    // Since the 12 Dec redeploy the fee stays in the stream: 0.650629 ADA nets more than the network fee.
    expect(withdrawNet(d, 650_629n)).toBe(650_629n - 3_253n - 450_000n);
    expect(withdrawNet(d, 50_000_000n)).toBe(50_000_000n - 250_000n - 450_000n);
    // Last 90 ADA: fee 0.45 on them, and the 0.5 ADA fee output is topped up to ~1.16 ADA by the payee.
    expect(withdrawNet(d, 90_000_000n)).toBe(90_000_000n - 450_000n - (1_160_000n - 500_000n) - 450_000n);
    expect(withdrawNet({ ...d, feeBps: 0 }, 5_000_000n)).toBe(4_550_000n);
  });

  it("cancel preview charges the payer the min-ADA top-ups and the network fee", () => {
    const d = { ...read(row(NFT))!.datum, feeBps: 50 }; // 100 ADA, 10 withdrawn, deposit 2
    const q = cancelPreview(d, 1_500_000); // due 40 ADA: whole fee 0.25 ADA (topped up), payee share above minimum
    expect(q.topUps).toBe(1_160_000n - 250_000n);
    expect(q.payerNet).toBe(50_000_000n + 2_000_000n - 910_000n - 450_000n);
    const early = cancelPreview(d, 1_100_000); // nothing due, but the 0.05 ADA held fee is still paid out
    expect(early.topUps).toBe(1_160_000n - 50_000n);
    expect(early.payerNet).toBe(90_000_000n + 2_000_000n - 1_110_000n - 450_000n);
  });
});

describe("cancelQuote", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("quotes at the latest block's time + TTL, whatever the local clock says", async () => {
    const d = read(row(NFT))!.datum; // runs 1,000 s to 2,000 s
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{ block_time: 1_200 }]))));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_238_000); // the wall clock 38 s ahead of the last block, as on preprod on 12 Dec
    const q = await cancelQuote(d);
    expect(q.validUntil).toBe(1_200_000 + CANCEL_TTL_MS);
    // The transaction (cancelParts) pays cancelSplit at its validUntil: the quote shows exactly those amounts.
    const tx = cancelSplit(d, q.validUntil);
    expect([q.payeeShare, q.fee]).toEqual([tx.payeeShare, tx.fee]);
    expect(q.payeeShare).not.toBe(cancelPreview(d, Date.now() + CANCEL_TTL_MS).payeeShare);
  });
});

describe("withoutSpent", () => {
  afterEach(() => vi.unstubAllGlobals());
  const cbor = (txHash: string, outputIndex: number, lovelace: string) =>
    toTxUnspentOutput({ input: { txHash, outputIndex }, output: { address: PAYEE, amount: [{ unit: "lovelace", quantity: lovelace }] } }).toCbor();
  const live = cbor("c4".repeat(32), 0, "10381167");
  const stale = cbor("41".repeat(32), 2, "3405532");

  // Regression, 11 Dec preprod: Lace still listed a UTxO its own Create had spent; Mesh took it as
  // collateral and the node refused the Cancel with InsufficientCollateral (DeltaCoin (-2746702)).
  it("drops UTxOs that Koios reports as spent from getUtxos and getCollateral", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify([{ tx_hash: "41".repeat(32), tx_index: 2, is_spent: true }])));
    vi.stubGlobal("fetch", fetch);
    const api = { getUtxos: async () => [live, stale], getCollateral: async () => [stale], getNetworkId: async () => 0 };
    const wallet = withoutSpent(api as never) as unknown as typeof api;
    expect(await wallet.getUtxos()).toEqual([live]);
    expect(await wallet.getCollateral()).toEqual([]);
    expect(await wallet.getNetworkId()).toBe(0);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body))._utxo_refs).toContain("41".repeat(32) + "#2");
  });
});
