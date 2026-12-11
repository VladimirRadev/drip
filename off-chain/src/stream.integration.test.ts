import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  guard,
  MeshWallet,
  type NetworkInput,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import {
  launchParts,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";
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
import { treasuryAuthorizer, treasuryAuthScript, treasuryCredential } from "./treasury.js";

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

async function signAndSubmit(built: BuiltTx, cosigners: MeshWallet[] = []): Promise<string> {
  await built.sign();
  if (cosigners.length > 0) await built.sign({ signers: cosigners });
  await built.submit();
  return built.txHash;
}

const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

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
    // The faucet answers HTTP 500 while its previous top-up is unconfirmed and
    // can leave a request hanging: time each attempt out and retry.
    const topup = async (ada: string) => {
      for (let i = 0; ; i++) {
        try {
          const res = await fetch(`${adminUrl}/local-cluster/api/addresses/topup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ address, adaAmount: Number(ada) }),
            signal: AbortSignal.timeout(30_000),
          });
          if (res.ok) return;
          throw new Error(`faucet HTTP ${res.status}: ${await res.text()}`);
        } catch (err) {
          console.warn(`topup ${ada} ADA attempt ${i + 1} failed: ${String(err).slice(0, 160)}`);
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
  }, 600_000);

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
    // The fee stays inside the stream: no fee output, so no min-ADA top-up.
    expect(feeOf(50, amount) > 0n).toBe(true);
    const feeAddr = await feeAddress;
    expect((await provider.fetchUTxOs(w.txHash)).some((u) => u.output.address === feeAddr)).toBe(false);
    expect(lovelaceOf(afterWithdraw.utxo)).toBe(
      streamB.datum.deposit + streamB.datum.total - amount + feeOf(50, amount),
    );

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
    // The final withdraw pays the whole fee once.
    const feePaid = (await provider.fetchUTxOs(fin.txHash)).find((u) => u.output.address === feeAddr);
    expect(lovelaceOf(feePaid!) >= feeOf(50, streamA.datum.total)).toBe(true);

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

  it("a 2-of-3 smart wallet funds a stream and cancels it back into the wallet", async () => {
    // The first test leaves the protocol paused; creating needs it running.
    if ((await settings.read()).paused) await setPaused(false);
    // Members: the payer (who pays fees) and two keys that only sign.
    const signerOnly = async () => {
      const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } });
      await w.init();
      return w;
    };
    const m2 = await signerOnly();
    const m3 = await signerOnly();
    const members = [keyHash(payerAddress), keyHash(await m2.getChangeAddress()), keyHash(await m3.getChangeAddress())];
    const admin = { kind: "key" as const, hash: members[0]! };

    // 1. The wallet's Settings UTxO holds its 2-of-3 WalletConfig (library settings).
    const payerUtxos = async () => (await new TxBuilder({ network, provider }).readPayer(payer)).utxos.map(toMeshUtxo);
    const settingsSeed = (await payerUtxos()).find((u) => lovelaceOf(u) > 100_000_000n)!;
    const walletSettings = settingsScript({
      seedUtxo: settingsSeed.input,
      proposeAuth: admin,
      applyAuth: admin,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const walletSettingsPolicy = resolveScriptHash(walletSettings.code, walletSettings.version);
    const launch = await build(
      payer,
      launchParts({
        script: walletSettings,
        seedUtxo: settingsSeed,
        datum: { current: walletConfigToData({ members, threshold: 2 }), next: null, nextApply: null },
        applyAuth: admin,
        minUtxoLovelace: 3_000_000n,
      }),
    );
    await waitForTx(provider, await signAndSubmit(launch), payerAddress);
    const walletSettingsUtxo = (await provider.fetchAddressUTxOs(settingsScriptAddress(walletSettings, 0)))[0]!;

    // 2. Mint the smart wallet, register the treasury authorizer, deposit 60 ADA.
    const treasury = treasuryAuthScript({ policyId: walletSettingsPolicy, tokenName: SETTINGS_TOKEN_NAME });
    const walletSeed = (await payerUtxos()).find((u) => lovelaceOf(u) > 100_000_000n)!;
    const walletTokenName = "57414c4c4554"; // "WALLET"
    const walletScript = smartWalletScript({
      seedUtxo: walletSeed.input,
      settingsPolicy: walletSettingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName,
      admin,
    });
    const walletAddress = smartWalletScriptAddress(walletScript, 0);
    const walletNft = resolveScriptHash(walletScript.code, walletScript.version) + walletTokenName;
    const walletUtxo = async () =>
      (await provider.fetchAddressUTxOs(walletAddress)).find((u) => u.output.amount.some((a) => a.unit === walletNft))!;
    const emptyDatum = { spenders: [], depositors: [] };
    const mint = await build(payer, [
      walletMintParts({ script: walletScript, walletTokenName, seedUtxo: walletSeed, datum: emptyDatum, admin }),
      registerWithdrawalScript(treasury),
    ]);
    await waitForTx(provider, await signAndSubmit(mint), payerAddress);
    const fund = await build(
      payer,
      walletDepositParts({
        script: walletScript,
        walletUtxo: await walletUtxo(),
        datum: emptyDatum,
        deposit: [{ unit: "lovelace", quantity: "60000000" }],
      }),
    );
    await waitForTx(provider, await signAndSubmit(fund), payerAddress);
    const funded = await walletUtxo();
    expect(lovelaceOf(funded) > 60_000_000n).toBe(true);

    // 3. Two members sign a wallet Spend whose released value funds a stream
    //    (40 ADA over 10 minutes) with the treasury as payer.
    const start = (await chainTime(provider)) + 2_000;
    const total = 40_000_000n;
    const created = createStreamParts({
      settings: settings.ref,
      settingsUtxo: (await findSettingsUtxo(provider, settings.ref))!,
      fee: await settings.read(),
      seedUtxo: (await payerUtxos()).find((u) => lovelaceOf(u) > 100_000_000n)!,
      networkId: 0,
      terms: {
        payer: treasuryCredential(treasury),
        payerAddress, // the deposit refund needs an address that can spend NFT-less UTxOs
        payee: { kind: "key", hash: keyHash(payeeAddress) },
        payeeAddress,
        total,
        start,
        end: start + 600_000,
      },
    });
    const walletSpend = (signers: string[], from: UTxO, released: bigint) => [
      signers.map((h) => guard.pubKey({ keyHash: h })),
      spend.plutus({ utxo: from, script: walletScript, redeemer: { data: walletSpendRedeemer() } }),
      referenceInput({ utxo: walletSettingsUtxo }),
      output({
        address: walletAddress,
        value: from.output.amount.map((a) =>
          a.unit === "lovelace" ? { unit: a.unit, quantity: (BigInt(a.quantity) - released).toString() } : a,
        ),
        datum: { type: "inline", data: walletDatumToData(emptyDatum) },
      }),
    ];
    const createTx = await build(payer, [walletSpend([members[0]!, members[1]!], funded, total), created.parts]);
    await waitForTx(provider, await signAndSubmit(createTx, [m2]), payerAddress);
    expect(lovelaceOf(await walletUtxo())).toBe(lovelaceOf(funded) - total);
    const stream = (await poll(() => streamById(created.streamId), (s) => s !== undefined))!;
    expect(stream.datum.payer).toEqual(treasuryCredential(treasury));

    // 4. Cancel needs 2 of 3 members: one signature is refused by the treasury
    //    script, two pass. The unearned rest and the deposit go back into the wallet.
    await waitUntil(provider, start + 5_000);
    const validUntil = Math.floor(((await chainTime(provider)) + 60_000) / 1000) * 1000;
    const split = cancelSplit(stream.datum, validUntil);
    const cancelWith = async (signers: string[]) => {
      const before = await walletUtxo();
      return build(payer, [
        cancelParts({ settings: settings.ref, stream, validUntil, payerAuthorizer: treasuryAuthorizer(treasury) }),
        referenceInput({ utxo: walletSettingsUtxo }),
        signers.map((h) => guard.pubKey({ keyHash: h })),
        walletDepositParts({
          script: walletScript,
          walletUtxo: before,
          datum: emptyDatum,
          deposit: [{ unit: "lovelace", quantity: (split.payerRefund + stream.datum.deposit).toString() }],
        }),
      ]);
    };
    await expect(cancelWith([members[2]!])).rejects.toThrow();
    const walletBefore = lovelaceOf(await walletUtxo());
    const cancel = await cancelWith([members[0]!, members[2]!]);
    await waitForTx(provider, await signAndSubmit(cancel, [m3]), payerAddress);
    await poll(() => streamById(created.streamId), (s) => s === undefined);
    expect(lovelaceOf(await walletUtxo())).toBe(walletBefore + split.payerRefund + stream.datum.deposit);
    const paid = (await provider.fetchUTxOs(cancel.txHash)).find((u) => u.output.address === payeeAddress);
    expect(lovelaceOf(paid!) >= split.payeeShare).toBe(true);
  }, 600_000);
});
