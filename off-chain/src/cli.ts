import { type BuiltTx, deserializeAddress, output, toMeshUtxo, TxBuilder } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";

import {
  connectFromEnv,
  createWalletFromEnv,
  deploymentFile,
  type DripEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { chainTime, launchSettings, type StreamSettingsValue } from "./settings.js";
import {
  cancelParts,
  cancelSplit,
  withdrawFee,
  createStreamParts,
  findSettingsUtxo,
  findStreams,
  hasBundledBlueprint,
  streamAddress,
  streamPolicyId,
  type StreamUtxo,
  withdrawable,
  withdrawParts,
} from "./stream.js";

// Runnable entry point for the Justfile recipes. Submits real transactions to
// the chain named by ../.env (a local devnet when INDEXER_URL is set, else
// Demeter or Koios on CARDANO_NETWORK) with the wallet in MNEMONIC
// (.env.local, gitignored).
//
//   npx tsx src/cli.ts status
//   npx tsx src/cli.ts settings-init [applyDelayMs] [feeBps]
//   npx tsx src/cli.ts pause | unpause
//   npx tsx src/cli.ts set-fee <feeBps> [feeAddress]
//   npx tsx src/cli.ts create <payeeAddress> <amount> <durationSec> [startInSec] [unit]
//   npx tsx src/cli.ts streams
//   npx tsx src/cli.ts withdraw <streamId> [amount]
//   npx tsx src/cli.ts cancel <streamId>
//   npx tsx src/cli.ts send <address> <lovelace>

function requireEnv(): DripEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just build-on-chain");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const file = deploymentFile(env);
  const deployment = loadDeployment(file);
  if (deployment === null) {
    throw new Error(`No Settings instance (${file} missing). Launch one first: settings-init`);
  }
  return { env, ...(await connectFromEnv({ env, deployment })) };
}

/** The payment credential of a bech32 address, as a library `Credential`. */
function credentialOf(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  if (scriptHash) return { kind: "script", hash: scriptHash };
  throw new Error(`Cannot read the payment credential of ${address}`);
}

async function submit(built: BuiltTx, label: string): Promise<string> {
  await built.sign();
  await built.submit();
  console.log(`${label}: ${built.txHash}`);
  return built.txHash;
}

const ada = (lovelace: bigint) => `${(Number(lovelace) / 1e6).toFixed(6)}`;

async function status(): Promise<void> {
  const { settings, provider, networkId, env } = await connect();
  const state = await settings.read();
  console.log(`Network: ${env.network} (${env.provider.kind})`);
  console.log(`Settings ${settings.ref.policyId}`);
  console.log(`  paused=${state.paused} fee=${state.feeBps} bps -> ${state.feeAddress}`);
  if (state.pending) {
    const p = state.pending;
    console.log(
      `  pending: paused=${p.value.paused} fee=${p.value.feeBps} bps (apply after ${new Date(p.applyAfter).toISOString()})`,
    );
  }
  console.log(`Stream policy ${streamPolicyId(settings.ref)}`);
  console.log(`Stream address ${streamAddress(settings.ref, networkId)}`);
  const now = await chainTime(provider);
  for (const s of await findStreams(provider, settings.ref, networkId)) printStream(s, now);
}

function printStream(s: StreamUtxo, now: number): void {
  const d = s.datum;
  const unit = d.assetPolicy === "" ? "ADA" : `${d.assetPolicy}.${d.assetName}`;
  const amount = (x: bigint) => (d.assetPolicy === "" ? ada(x) : x.toString());
  console.log(`- stream ${s.streamId} (${s.utxo.input.txHash}#${s.utxo.input.outputIndex})`);
  console.log(`    ${amount(d.total)} ${unit} ${new Date(d.start).toISOString()} -> ${new Date(d.end).toISOString()}`);
  console.log(`    payee ${d.payeeAddress}`);
  console.log(`    withdrawn ${amount(d.withdrawn)}, withdrawable now ${amount(withdrawable(d, now))}`);
}

async function settingsInit(applyDelay: number, feeBps: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
    value: { feeBps },
  });
  const txHash = await submit(built, "Settings launched");
  await waitForTx(provider, txHash, address);
  const file = deploymentFile(env);
  saveDeployment(deployment, file);
  console.log(`  saved to ${file}`);
}

async function changeSettings(change: (s: StreamSettingsValue) => StreamSettingsValue): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  const target = change(state);
  const same = (a: StreamSettingsValue, b: StreamSettingsValue) =>
    a.paused === b.paused && a.feeBps === b.feeBps && a.feeAddress === b.feeAddress;
  if (same(state, target) && state.pending === null) {
    console.log("Settings already hold that value; nothing to do.");
    return;
  }
  let applyAfter: number;
  if (state.pending && same(state.pending.value, target)) {
    applyAfter = state.pending.applyAfter;
    console.log("That value is already proposed; applying it.");
  } else {
    const proposal = await settings.propose(target);
    await waitForTx(provider, await submit(proposal.built, "Proposed"), address);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply…`);
  await waitUntil(provider, applyAfter);
  await waitForTx(provider, await submit(await settings.apply(), "Applied"), address);
  console.log(`Settings now: paused=${target.paused} fee=${target.feeBps} bps -> ${target.feeAddress}`);
}

async function create(
  payeeAddress: string,
  amount: bigint,
  durationSec: number,
  startInSec: number,
  unit: string,
): Promise<void> {
  const { settings, provider, wallet, network, networkId } = await connect();
  const payerAddress = await wallet.getChangeAddress();
  const settingsUtxo = (await findSettingsUtxo(provider, settings.ref))!;
  const state = await settings.read();
  const builder = new TxBuilder({ network, provider });
  const utxos = (await builder.readPayer(wallet)).utxos.map(toMeshUtxo);
  const seed = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
  if (seed === undefined) throw new Error("No UTxOs in the wallet");
  const start = (await chainTime(provider)) + startInSec * 1000;
  const { parts, streamId } = createStreamParts({
    settings: settings.ref,
    settingsUtxo,
    fee: state,
    seedUtxo: seed,
    networkId,
    terms: {
      payer: credentialOf(payerAddress),
      payerAddress,
      payee: credentialOf(payeeAddress),
      payeeAddress,
      assetPolicy: unit === "lovelace" ? "" : unit.slice(0, 56),
      assetName: unit === "lovelace" ? "" : unit.slice(56),
      total: amount,
      start,
      end: start + durationSec * 1000,
    },
  });
  const built = await builder.build(parts, { payer: wallet });
  await waitForTx(provider, await submit(built, "Stream created"), payerAddress);
  console.log(`  stream id: ${streamId}`);
}

async function findStream(id: string) {
  const ctx = await connect();
  const stream = (await findStreams(ctx.provider, ctx.settings.ref, ctx.networkId)).find(
    (s) => s.streamId === id,
  );
  if (!stream) throw new Error(`No live stream ${id}`);
  return { ...ctx, stream };
}

async function withdraw(id: string, amountArg: string | undefined): Promise<void> {
  const { settings, provider, wallet, network, stream } = await findStream(id);
  const validFrom = await chainTime(provider);
  const amount = amountArg ? BigInt(amountArg) : withdrawable(stream.datum, validFrom);
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build(
    withdrawParts({ settings: settings.ref, stream, amount, validFrom }),
    { payer: wallet },
  );
  const fee = withdrawFee(stream.datum, amount);
  await waitForTx(
    provider,
    await submit(built, `Withdrew ${amount} (payee gets ${amount - fee}, fee ${fee} stays in the stream)`),
    await wallet.getChangeAddress(),
  );
}

async function cancel(id: string): Promise<void> {
  const { settings, provider, wallet, network, stream } = await findStream(id);
  // Valid for 3 minutes from the tip, on a whole second (slot boundary).
  const validUntil = Math.floor(((await chainTime(provider)) + 180_000) / 1000) * 1000;
  const split = cancelSplit(stream.datum, validUntil);
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build(
    cancelParts({ settings: settings.ref, stream, validUntil }),
    { payer: wallet },
  );
  await waitForTx(provider, await submit(built, "Cancelled"), await wallet.getChangeAddress());
  console.log(`  payee ${split.payeeShare}, fee ${split.fee}, payer refund ${split.payerRefund}`);
}

async function send(address: string, lovelace: bigint): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const built = await new TxBuilder({ network, provider }).build(
    [output({ address, value: { lovelace } })],
    { payer: wallet },
  );
  await waitForTx(provider, await submit(built, `Sent ${ada(lovelace)} ADA`), address);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
    case "streams":
      return status();
    case "settings-init":
      return settingsInit(Number(args[0] ?? "0"), Number(args[1] ?? "0"));
    case "pause":
      return changeSettings((s) => ({ ...s, paused: true }));
    case "unpause":
      return changeSettings((s) => ({ ...s, paused: false }));
    case "set-fee":
      if (args.length < 1) throw new Error("usage: set-fee <feeBps> [feeAddress]");
      return changeSettings((s) => ({
        ...s,
        feeBps: Number(args[0]),
        feeAddress: args[1] ?? s.feeAddress,
      }));
    case "create":
      if (args.length < 3) {
        throw new Error("usage: create <payeeAddress> <amount> <durationSec> [startInSec] [unit]");
      }
      return create(args[0]!, BigInt(args[1]!), Number(args[2]), Number(args[3] ?? "0"), args[4] ?? "lovelace");
    case "send":
      if (args.length < 2) throw new Error("usage: send <address> <lovelace>");
      return send(args[0]!, BigInt(args[1]!));
    case "withdraw":
      if (args.length < 1) throw new Error("usage: withdraw <streamId> [amount]");
      return withdraw(args[0]!, args[1]);
    case "cancel":
      if (args.length < 1) throw new Error("usage: cancel <streamId>");
      return cancel(args[0]!);
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | settings-init | pause | unpause | set-fee | create | withdraw | cancel`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
