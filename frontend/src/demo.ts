// Demo data (?demo in the URL): sample streams around the current time, so the
// screens can be explored without a wallet or before the preprod deploy. The UI
// labels it as demo data and refuses to build transactions from it.
import type { Stream, StreamDatum } from "./drip";

export const DEMO = new URLSearchParams(location.search).has("demo");
export const DEMO_ME = { kind: "key" as const, hash: "efe75f21e0380f3c3fcd0f35fb5d443c8c672e71fa2e3751723f7361" };
const ME_ADDR = "addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdmc4z5svz743cena5fdpr8epxkcysskskgkg6t4yzg0jcqt3cfja";
const OTHER = { kind: "key" as const, hash: "079a313d475992d4fd4685e4d364629292fe15f084aa179a87578e94" };
const OTHER_ADDR = "addr_test1qqre5vfagave948ag6z7f5myv2ff9ls47zz259u6satca9r9r6wkrwldmm4s6hcy7x3wvz3z04tldrsxxxlyxlcs5nxqwdf7ts";

const H = 3_600_000;
const D = 24 * H;

export function demoStreams(now: number): Stream[] {
  const make = (i: number, incoming: boolean, ada: number, start: number, span: number, withdrawnAda = 0): Stream => {
    const datum: StreamDatum = {
      payer: incoming ? OTHER : DEMO_ME,
      payerAddress: incoming ? OTHER_ADDR : ME_ADDR,
      payee: incoming ? DEMO_ME : OTHER,
      payeeAddress: incoming ? ME_ADDR : OTHER_ADDR,
      assetPolicy: "",
      assetName: "",
      total: BigInt(ada) * 1_000_000n,
      start,
      end: start + span,
      withdrawn: BigInt(withdrawnAda) * 1_000_000n,
      deposit: 1_900_000n,
      feeBps: 50, // as preprod Settings
      feeAddress: OTHER_ADDR,
    };
    const streamId = `d${i}`.padEnd(64, "0");
    return { streamId, datum, utxo: { input: { txHash: streamId, outputIndex: 0 }, output: { address: "", amount: [] } } };
  };
  return [
    make(1, true, 3000, now - 9 * D, 30 * D, 600),
    make(2, true, 120, now - 50 * 60_000, 2 * H),
    make(3, false, 250, now - 40 * 60_000, 2 * H),
    make(4, false, 1200, now + 3 * H, 7 * D),
    make(5, true, 60, now - 2 * D, D, 20),
  ];
}
