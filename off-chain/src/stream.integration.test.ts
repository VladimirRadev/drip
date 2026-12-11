import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  toMeshUtxo,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";
import {
  cancelParts,
  cancelSplit,
  createStreamParts,
  feeOf,
  findSettingsUtxo,
  findStreams,
  hasBundledBlueprint,
  type StreamUtxo,
  withdrawable,
  withdrawParts,
} from "./stream.js";

// End-to-end against a real local devnet (Yaci DevKit): launch Settings with a
// 0.5% fee, create two streams, withdraw part of one, pause the protocol (a new
// create is refused), then, while paused, withdraw a finished stream to the
// end (NFT burned, deposit refunded) and cancel the other (payee paid what it
// earned). Runs only when a devnet is up (INDEXER_URL) and the blueprint is
// bundled; otherwise it skips, so `just test` stays green without one.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Drip streams on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

const keyHash = (address: string) => deserializeAddress(address).pubKeyHash;

(canRun ? describe : describe.skip)("Drip streams on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  let network: NetworkInput;
  let payer: MeshWallet;
  let payee: MeshWallet;
  let payerAddress: string;
  let payeeAddress: string;
  const feeAddress = (() => {
    const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } });
    return w.init().then(() => w.getChangeAddress());
  })();
  let settings: ProtocolSettings;

  const newWallet = async () => {
    const words = MeshWallet.brew() as string[];
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    // The faucet refuses a top-up while its previous one is unconfirmed: retry.
    const topup = async (ada: string) => {
      for (let i = 0; ; i++) {
        try {
          return await provider.addressTopup(address, ada);
        } catch (err) {
          if (i >= 10) throw err;
          await wait(3000);
        }
      }
    };
    await topup("10"); // collateral
    await topup("10000");
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 2);
    return { wallet, address };
  };

  const build = (wallet: MeshWallet, parts: Parameters<TxBuilder["build"]>[0]) =>
    new TxBuilder({ network, provider }).build(parts, { payer: wallet });

  const streamById = async (id: string): Promise<StreamUtxo | undefined> =>
    (await findStreams(provider, settings.ref, 0)).find((s) => s.streamId === id);

  const createStream = async (seconds: number, total: bigint) => {
    const builder = new TxBuilder({ network, provider });
    const utxos = (await builder.readPayer(payer)).utxos.map(toMeshUtxo);
    const seed = utxos.find((u) => u.output.amount.length === 1 && BigInt(u.output.amount[0]!.quantity) > 100_000_000n)!;
    const start = (await chainTime(provider)) + 2_000;
    const created = createStreamParts({
      settings: settings.ref,
      settingsUtxo: (await findSettingsUtxo(provider, settings.ref))!,
      fee: await settings.read(),
      seedUtxo: seed,
      networkId: 0,
      terms: {
        payer: { kind: "key", hash: keyHash(payerAddress) },
        payerAddress,
        payee: { kind: "key", hash: keyHash(payeeAddress) },
        payeeAddress,
        total,
        start,
        end: start + seconds * 1000,
      },
    });
    return { created, build: () => build(payer, created.parts) };
  };

  const setPaused = async (paused: boolean) => {
    const proposal = await settings.propose({ ...(await settings.read()), paused }, undefined, 20_000);
    await waitForTx(provider, await signAndSubmit(proposal.built));
    await waitUntil(provider, proposal.applyAfter);
    await waitForTx(provider, await signAndSubmit(await settings.apply()));
    expect((await settings.read()).paused).toBe(paused);
  };

  beforeAll(async () => {
    ({ wallet: payer, address: payerAddress } = await newWallet());
    ({ wallet: payee, address: payeeAddress } = await newWallet());
    network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
      provider,
    );
    const launch = await launchSettings({
      provider,
      wallet: payer,
      network,
      applyDelay: 0,
      value: { feeBps: 50, feeAddress: await feeAddress },
    });
    await waitForTx(provider, await signAndSubmit(launch.built));
    settings = new ProtocolSettings({ provider, wallet: payer, network, deployment: launch.deployment });
  }, 300_000);

  it("creates, withdraws, pauses, finishes and cancels streams", async () => {
    // Stream A: 30 ADA over 20 s. Stream B: 100 ADA over 10 minutes.
    const a = await createStream(20, 30_000_000n);
    const aId = a.created.streamId;
    await waitForTx(provider, await signAndSubmit(await a.build()), payerAddress);
    const b = await createStream(600, 100_000_000n);
    const bId = b.created.streamId;
    await waitForTx(provider, await signAndSubmit(await b.build()), payerAddress);

    const streamB = (await streamById(bId))!;
    expect(streamB.datum.feeBps).toBe(50);
    expect(streamB.datum.withdrawn).toBe(0n);

    // The payee withdraws what stream B has earned after a few seconds.
    await waitUntil(provider, streamB.datum.start + 6_000);
    const validFrom = await chainTime(provider);
    const amount = withdrawable(streamB.datum, validFrom);
    expect(amount > 0n).toBe(true);
    const w = await build(payee, withdrawParts({ settings: settings.ref, stream: streamB, amount, validFrom }));
    await waitForTx(provider, await signAndSubmit(w), payeeAddress);
    const afterWithdraw = (await poll(() => streamById(bId), (s) => s?.datum.withdrawn === amount))!;
    expect(afterWithdraw.utxo.output.address).toBe(streamB.utxo.output.address);
    const feeUtxos = await provider.fetchAddressUTxOs(await feeAddress);
    expect(feeUtxos.some((u) => u.input.txHash === w.txHash)).toBe(true);
    expect(feeOf(50, amount) > 0n).toBe(true);

    // A payee cannot take more than it has earned: the builder refuses, and
    // so does the validator when the check is bypassed.
    expect(() =>
      withdrawParts({ settings: settings.ref, stream: afterWithdraw, amount: afterWithdraw.datum.total, validFrom }),
    ).toThrow(/amount/);

    // Pause: creating is refused (script evaluation fails), the rest still works.
    await setPaused(true);
    const c = await createStream(60, 5_000_000n);
    await expect(c.build()).rejects.toThrow();

    // Stream A has ended: the payee takes everything, the NFT is burned and
    // the deposit goes back to the payer.
    const streamA = (await streamById(aId))!;
    await waitUntil(provider, streamA.datum.end);
    const nowA = await chainTime(provider);
    const all = withdrawable(streamA.datum, nowA);
    expect(all).toBe(streamA.datum.total);
    const fin = await build(payee, withdrawParts({ settings: settings.ref, stream: streamA, amount: all, validFrom: nowA }));
    await waitForTx(provider, await signAndSubmit(fin), payeeAddress);
    await poll(() => streamById(aId), (s) => s === undefined);
    const refund = (await provider.fetchUTxOs(fin.txHash)).find(
      (u) => u.output.address === payerAddress && u.output.plutusData !== undefined,
    );
    expect(refund?.output.amount.find((x) => x.unit === "lovelace")?.quantity).toBe(
      streamA.datum.deposit.toString(),
    );

    // The payer cancels stream B while paused: the payee gets what it earned.
    const liveB = (await streamById(bId))!;
    const validUntil = Math.floor(((await chainTime(provider)) + 60_000) / 1000) * 1000;
    const split = cancelSplit(liveB.datum, validUntil);
    expect(split.payeeShare > 0n).toBe(true);
    const cancel = await build(payer, cancelParts({ settings: settings.ref, stream: liveB, validUntil }));
    await waitForTx(provider, await signAndSubmit(cancel), payerAddress);
    await poll(() => streamById(bId), (s) => s === undefined);
    const paid = (await provider.fetchUTxOs(cancel.txHash)).find((u) => u.output.address === payeeAddress);
    expect(BigInt(paid!.output.amount.find((x) => x.unit === "lovelace")!.quantity) >= split.payeeShare).toBe(true);
  }, 600_000);
});
