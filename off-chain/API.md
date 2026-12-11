# drip-off-chain API (for the frontend and other consumers)

Import from the package root (`import { ... } from "drip-off-chain"`): `src/stream.ts` and `src/settings.ts`. Both are
browser-safe (no Node imports). `drip-off-chain/node` (`src/node.ts`) is Node-only (dotenv, mnemonic wallet).

Every action returns Mesh 2 `TxBuilder` parts, in the style of `@contracts-library/meshjs`, so it can be combined with
library parts in one transaction. Build, sign and submit with the connected wallet:

```ts
const builder = new TxBuilder({ network: "preprod", provider });   // provider: e.g. new KoiosProvider("preprod")
const built = await builder.build(parts, { payer: wallet });        // wallet: a Mesh TxWallet (CIP-30 browser wallet)
await built.sign(); await built.submit();                           // built.txHash
```

**Koios:** construct it as `new KoiosProvider("preprod")`. The URL form (`new KoiosProvider("https://preprod.koios.rest/api/v1")`)
sends `Authorization: Bearer undefined` in Mesh 2.0.1; Koios rejects it and `fetchAddressUTxOs` silently returns `[]`.

Amounts are `bigint` (lovelace for ADA, base units for tokens). Times are POSIX **milliseconds** (`number`). Use the
chain tip time (`chainTime(provider)`) as "now" for transactions, not the local clock.

## Deployment (preprod)

Live on preprod (redeployed 12 Dec 2026 after the security review): Settings policy
`e1d5abab286ff1e73d90d5e1878247674aab85ca23f32a1021cd898d` (unchanged), stream policy
`14cc54086d1c51c2d9dd8e74b8a75e68870c63f2f07776465f0874f7`, stream address
`addr_test1wq2vc4qgd5w9rskemk88fw98te5gwrrr7tc8wajxtuy8facfqkkzh` (fee 50 bps). The old stream policy `ec5771a4…` is
retired and holds no UTxO. `off-chain/settings.preprod.json`
holds the Settings deployment (`SettingsDeployment`); everything else is derived from it:

```ts
const settingsRef = settingsRefFor(deployment, 0);   // { policyId, tokenName, address } of the Settings NFT
const settings = new ProtocolSettings({ provider, wallet, network: "preprod", deployment });
```

## Types

```ts
type Credential = { kind: "key"; hash: string } | { kind: "script"; hash: string };   // from @contracts-library/meshjs
type SettingsRef = { policyId: string; tokenName: string; address: string };
type StreamDatum = {
  payer: Credential; payerAddress: string;      // payer authorizes Cancel; payerAddress gets the deposit back
  payee: Credential; payeeAddress: string;      // payee authorizes Withdraw; payeeAddress gets its share on Cancel
  assetPolicy: string; assetName: string;       // "" "" = ADA; assetName is hex
  total: bigint; start: number; end: number;    // total streamed linearly over [start, end] (ms)
  withdrawn: bigint;                            // already paid out (fee included)
  deposit: bigint;                              // lovelace owned by the payer (min-ADA), default minStreamDeposit (~2.8 ADA)
  feeBps: number; feeAddress: string;           // copied from Settings at creation, fixed for the stream's life
};
type StreamUtxo = { utxo: UTxO; datum: StreamDatum; streamId: string };   // streamId = NFT name (hex, 32 bytes)
type StreamSettingsValue = { paused: boolean; feeBps: number; feeAddress: string };
type SettingsState = StreamSettingsValue & { pending: { value: StreamSettingsValue; applyAfter: number } | null };
```

## Reading

| Function | Returns |
|---|---|
| `findStreams(fetcher, settingsRef, networkId, stakeKeyHashes?)` | `Promise<StreamUtxo[]>`: all live streams. Payee view: filter `s.datum.payee.hash === myKeyHash`; payer view: `s.datum.payer.hash`. |
| `toStreamUtxo(utxo, policyId, networkId)` | `StreamUtxo \| undefined` |
| `decodeStreamDatum(cbor, networkId)` | `StreamDatum` |
| `earnedAt(total, start, end, nowMs)` | `bigint`: earned by `nowMs` (same curve as on-chain; use it for the live ticker) |
| `withdrawable(datum, nowMs)` | `bigint`: earned minus withdrawn, >= 0 (before the fee) |
| `withdrawFee(datum, amount)` | `bigint`: the fee a withdraw of `amount` charges; the payee receives `amount - withdrawFee` |
| `feeOf(feeBps, amount)` | `bigint`: fee on a cumulative amount (`floor(amount * feeBps / 10000)`) |
| `cancelSplit(datum, nowMs)` | `{ due, fee, payeeShare, payerRefund }`: `fee` is the whole fee paid on cancel (held + on `due`); `payeeShare = due - withdrawFee(datum, due)`; `payerRefund` excludes the deposit |
| `streamValue(datum, policyId, streamId)` | exact value of a live stream UTxO: `deposit + total - withdrawn + feeOf(feeBps, withdrawn)` + NFT |
| `streamIdOf({ txHash, outputIndex })` | `string`: id a create with this seed will mint |
| `streamPolicyId(settingsRef)`, `streamAddress(settingsRef, networkId, stakeKeyHash?)`, `streamScript(settingsRef)` | ids / address / `PlutusScript` |
| `findSettingsUtxo(fetcher, settingsRef)` | `Promise<UTxO \| undefined>` |
| `chainTime(fetcher)` | `Promise<number>`: tip time in ms (Blockfrost, Yaci and Koios providers) |
| `new ProtocolSettings({ provider, wallet, network, deployment })` | `.ref`, `.read(): Promise<SettingsState>`, `.fetch()`, `.propose(value, now?)`, `.apply(now?)` |

## Building transactions

```ts
createStreamParts(p: {
  settings: SettingsRef;
  settingsUtxo: UTxO;                                   // findSettingsUtxo(...)
  fee: { feeBps: number; feeAddress: string };          // (await settings.read()) works directly
  seedUtxo: UTxO;                                       // a key-locked UTxO of the paying wallet (Mesh UTxO shape)
  terms: { payer; payerAddress; payee; payeeAddress; assetPolicy?; assetName?; total; start; end; deposit? };
  networkId: number;
  stakeKeyHash?: string;                                // optional: lock at the script address staked to this key
}): { parts: PartEntry[]; streamId: string; address: string; datum: StreamDatum }

withdrawParts(p: {
  settings: SettingsRef; stream: StreamUtxo;
  amount: bigint;                                       // 0 < amount <= withdrawable(datum, validFrom)
  validFrom: number;                                    // chain tip time
  payeeAuthorizer?: ScriptAuthorizer;                   // only for a script payee
}): PartEntry[]

cancelParts(p: {
  settings: SettingsRef; stream: StreamUtxo;
  validUntil: number;                                   // > chain tip; payee is paid earned(validUntil); e.g. tip + 180_000
  payerAuthorizer?: ScriptAuthorizer;                   // only for a script payer (smart wallet)
}): PartEntry[]
```

- **Create** fails on-chain while Settings `paused` is true. Withdraw and Cancel never read Settings.
- **Fee model (since the 12 Dec redeploy):** the fee is charged on the cumulative amount withdrawn and stays inside the
  stream UTxO; it is paid once, when the stream closes. A partial withdraw has **no fee output** (no min-ADA top-up).
- **Withdraw** sends `amount - withdrawFee(datum, amount)` to the builder's change address (the connected wallet). When
  the last unit is taken, the NFT is burned, `feeOf(feeBps, total)` goes to `feeAddress` and the deposit back to
  `payerAddress` (each raised to min-ADA if below it, paid by the payee).
- **Cancel** pays `payeeShare` to `payeeAddress` and `fee` to `feeAddress` (raised to min-ADA if below it, paid by the
  payer); the rest and the deposit go to the builder's change address.
- **Create** throws unless `payeeAddress` is a key address, and, for a key payee, the address of that key (the validator
  enforces the second rule).
- A seed UTxO for create in the browser: take one from `await wallet.getUtxos()` (Mesh `UTxO` shape) that holds only ADA.

Admin (Settings): `settings.propose({ paused, feeBps, feeAddress })` then, after `applyAfter`, `settings.apply()`. Only
the deployment's `authKeyHash` key can do it. `feeBps` is capped at 100 on-chain.

Constants: `MAX_FEE_BPS = 100`, `LANGUAGE_VERSION = "V3"`. `minStreamDeposit(datum, address, policyId, streamId)` gives the
default (and minimum) deposit; `createStreamParts` applies it when `terms.deposit` is left out.

## Smart-wallet payer (2-of-3 treasury)

`src/treasury.ts`. A ContractsLibrary smart wallet can be a stream payer through the `treasury_auth` withdraw-0 script,
which approves when M of the wallet's N members sign (read from the wallet's own Settings UTxO).

```ts
treasuryAuthScript({ policyId: walletSettingsPolicy, tokenName: SETTINGS_TOKEN_NAME }): PlutusScript
treasuryCredential(script): Credential          // use as terms.payer
treasuryAuthorizer(script): ScriptAuthorizer    // pass to cancelParts({ ..., payerAuthorizer })
```

- Register the script once: the library's `registerWithdrawalScript(script)` part.
- Create: compose a wallet Spend (members sign) with `createStreamParts`; the value the wallet releases funds the stream.
- Cancel: `cancelParts({ ..., payerAuthorizer })` + `referenceInput(walletSettingsUtxo)` + `guard.pubKey` for M members
  + the library's `walletDepositParts` to put the refund back into the wallet. Keep `terms.payerAddress` a plain
  address (an NFT-less output at the wallet address is unspendable).
- Full working example: the second test of `src/stream.integration.test.ts`.
