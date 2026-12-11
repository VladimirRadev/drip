# Drip: per-second payment streams on Cardano

**Team:** Vladimir Radev (solo) · Cardano DevX Hackathon 2026 · built with `cardano-init` 0.6.1 and IOG's
ContractsLibrary v0.2.0 (Aiken + MeshJS) · deployed on **preprod**

**Live app:** https://drip-streams.netlify.app (preprod; connect a CIP-30 wallet such as Lace set to Preprod, or open
https://drip-streams.netlify.app/?demo to look around without one). Frontend docs: [`frontend/README.md`](frontend/README.md).

A payer locks ADA (or one native token) for a payee over a time window `[start, end]`. The payee's balance grows every
second and the payee withdraws whatever has accrued, whenever it wants. The payer can cancel at any time: in **one
transaction** the payee receives everything earned up to that moment and the payer gets the rest back. A protocol fee
(basis points, capped at 1% on-chain) and a pause switch live in a ContractsLibrary **Settings** UTxO. Payer and payee
are `Credential`s, so either can be a key, a multisig, a DAO or any script that authorizes with a withdraw-0.

Use cases: payroll and contractor pay, grant disbursement for Catalyst-funded teams and DAO treasuries, vesting-like
token distributions that the funder can stop.

## IOG candidate #39: "Streaming Payments: distinct contract or a configuration of Linear Vesting?"

**A distinct contract that reuses vesting's math.** Drip calls the library's `vested_quantity` for the accrual curve,
but three requirements cannot be expressed as a vesting configuration:

1. **Partial-withdrawal accounting.** Vesting re-checks the remainder against an immutable datum. A stream records
   `withdrawn` in its datum, so the fee is charged per payout and the cancel split knows what was already paid.
2. **Cancel-split.** Vesting's `Cancel` lets the locker take everything after `recovery_time`, including vested but
   unclaimed funds. A stream's `Cancel` works at any time and must pay the payee everything earned by the transaction's
   validity **upper** bound, in the same transaction.
3. **Protocol settings.** Fee and pause come from a Settings UTxO, and the fee terms are frozen into each stream at
   creation, so an admin can never change a live stream.

## How it works

```mermaid
flowchart LR
  subgraph Payer["Payer (key, or smart wallet 2-of-3)"]
    P[wallet]
  end
  subgraph Chain["Cardano (preprod)"]
    S[("Settings UTxO<br/>pause, fee_bps, fee_address<br/>(ContractsLibrary settings_typed)")]
    ST[("Stream UTxO<br/>NFT stream_id + funds<br/>datum: terms, withdrawn")]
    F[fee address]
  end
  E[payee]
  P -- "Create: mint NFT (one-shot seed)<br/>reads Settings as reference input" --> ST
  S -. reference input .-> ST
  ST -- "Withdraw (payee, lower bound):<br/>earned - withdrawn, fee tagged" --> E
  ST -- fee --> F
  ST -- "Cancel (payer, upper bound):<br/>payee share + fee tagged, NFT burned" --> E
  ST -- rest + deposit --> P
```

- One Aiken **multivalidator** `stream` (mint + spend share one hash): `on-chain/validators/stream.ak` is a thin
  wrapper over `on-chain/lib/drip/stream.ak`, the same split as the library's own validators.
- Each stream is an NFT-threaded UTxO: NFT name `stream_id = blake2b_256(cbor(seed))`, value exactly
  `NFT + (total - withdrawn) of the asset + deposit lovelace`, nothing else.
- The payee's clock is the validity **lower** bound (it cannot claim the future); the payer's clock is the **upper**
  bound (it cannot pay the payee less than earned). Every payout the validator relies on carries the stream id as its
  inline datum, which stops one output from paying for two streams (double satisfaction).
- Full protocol spec: [`spec/stream.md`](spec/stream.md).

## How ContractsLibrary and cardano-init are used

| Piece | Where | How |
|---|---|---|
| `cardano-init --contracts-library --devnet yaci` | first commit `af48d03` | Scaffold kept intact: the blueprint seam (`blueprint/plutus.json`, bundled into the off-chain package), the `.env` connection seam, per-component `Justfile`s, Yaci devnet integration test. The gift card example was replaced, as `AGENTS.md` asks. |
| Linear vesting `vested_quantity` | `lib/drip/stream.ak` `earned` | The accrual curve on-chain; `vestedQuantity` from `@contracts-library/meshjs` off-chain (`earnedAt`). Both are checked against one vectors file, [`spec/test-vectors.json`](spec/test-vectors.json). |
| `authorization.is_authorized` | Withdraw, Cancel | Payer and payee are `Credential`s: key signature, or a script via withdraw-0. Off-chain the library's `authorizationParts` adds the signer or the withdraw-0. |
| Settings (`settings_typed`) | `lib/protocol_settings.ak`, `off-chain/src/settings.ts` | `get_settings_datum` reads pause + fee as a reference input on Create; launched, proposed and applied with the library's `launchParts` / `proposeParts` / `applyParts` (two-step change with `apply_delay`). |
| Smart wallet (M-of-N) + `smart_wallet/checks.signed_m_of_n` + `withdraw_zero` | `validators/treasury.ak`, `off-chain/src/treasury.ts` | A 2-of-3 smart wallet is a stream payer: our `treasury_auth` withdraw-0 script approves when 2 of the wallet's 3 members sign, read from the wallet's own Settings. The devnet e2e funds a stream with a wallet `Spend` and cancels it with the refund going back through `walletDepositParts`; one signature is refused. |
| `addressToData`, `credentialToData`, `Credential` | `off-chain/src/stream.ts` | Datum codec, identical to the library's encoding. |
| Mesh 2 `TxBuilder` parts | `createStreamParts`, `withdrawParts`, `cancelParts` | Same style as the library builders, so a stream action combines with any library parts in one transaction. |

The validator follows the library's composability rules (ARCHITECTURE §1.1): it asserts only about its own UTxOs,
authorization, the validity range and outputs tagged for its stream, never about transaction size or unrelated UTxOs.

## Security model

Threats, defenses and the test that proves each one: [`spec/stream.md` § Security model](spec/stream.md#security-model).
In short:

| Attack | Result |
|---|---|
| Withdraw more than earned, claim future time, rounding abuse (fuzzed) | rejected |
| Payer underpays the payee on Cancel (fuzzed) | rejected |
| One payout counted for two streams (double satisfaction) | rejected |
| Change any datum field, the stake credential or the address of the continuing output | rejected |
| Forge a stream NFT (no seed, mint 2, wrong name, foreign address, bad datum) | rejected |
| Add token dust or extra value to a stream UTxO | rejected |
| Skip, shorten, misdirect or untag the fee; fee above 1% | rejected |
| Pause traps earned money | impossible: pause blocks Create only |
| Admin raises the fee of a live stream, or closes Settings to freeze streams | impossible: fee terms are in the datum, Withdraw and Cancel never read Settings |

**Tests:** 105 Aiken tests (101 unit + 4 property-based with `aiken-lang/fuzz`; every attack is a named test that
changes exactly one thing of a valid transaction), 46 vitest tests (shared vectors, codec, builders) and two Yaci
devnet end-to-end tests: (1) create, withdraw, pause, refused create, final withdraw with burn and deposit refund,
cancel while paused; (2) a 2-of-3 smart wallet funds a stream, a cancel with one signature is refused, a cancel with
two signatures pays the payee and returns the rest into the wallet. A mutation run that disabled each validator condition in turn showed every condition caught by at least one
named test (one condition is redundant by construction and kept as defense in depth; see the spec).

## Preprod deployment

| What | Value |
|---|---|
| Settings NFT policy | `e1d5abab286ff1e73d90d5e1878247674aab85ca23f32a1021cd898d` (seed `70173a7c…e611#0`, fee 50 bps, apply delay 60 s) |
| Stream policy = script hash | `ec5771a41d31c7ca44c1a273107476acf5cf07be5955e282f6a0e4c4` |
| Stream address | `addr_test1wrk9wudyr5cu0jjycx38xyr5w6k0tnc8hev4tc5z76swf3qpkxats` |
| Deployment file | [`off-chain/settings.preprod.json`](off-chain/settings.preprod.json) (everything else derives from it and `blueprint/plutus.json`) |

Real transactions, deployer wallet to user wallet (11 Dec 2026):

| Step | Transaction |
|---|---|
| Launch Settings | [`8c5fb899…a0b2`](https://preprod.cardanoscan.io/transaction/8c5fb8996d66a69a2bd4b6bb14c006f04bbe2e79c0c671ddf1de66f00e7ea0b2) |
| Create stream A: 1,000 tADA over 14 days (runs until 25 Dec) | [`3bee358f…0fae`](https://preprod.cardanoscan.io/transaction/3bee358f9d111909050b0e7d3cea27e3303e2d9583c74d68ab3f6ece40950fae) |
| Create stream B: 20 tADA over 10 minutes | [`b6bd40a6…676a`](https://preprod.cardanoscan.io/transaction/b6bd40a60fbcb6f6af30589f10bc4d5607e2a241ab4dc5b2a33e92c9ff4c676a) |
| Create stream C: 5 tADA over 2 minutes | [`6bcd068b…757f`](https://preprod.cardanoscan.io/transaction/6bcd068b866df0a879c931e3a19361b2d7f29f26fd09b4fafe9ac576b663757f) |
| Payee withdraws from A (partial, stream continues) | [`078def6f…9b0b`](https://preprod.cardanoscan.io/transaction/078def6f4be83333c5f4fa35d9016f4e94e7ab1cee58ee75914f5c7988ab9b0b) |
| Payer cancels B: payee 10.381167, fee 0.052166, payer 9.566667 tADA | [`c4422b64…3a1c`](https://preprod.cardanoscan.io/transaction/c4422b647932f9871d982d56ea09ccdf6a8d5d2d3dad035e58db97d512773a1c) |
| Payee withdraws all of C: NFT burned, deposit refunded to the payer | [`41b9110f…6b0a`](https://preprod.cardanoscan.io/transaction/41b9110f382bfb4e74cfc82a63b5ce2ba721f41fa7fca72c005db9ed70d06b0a) |

## How to run

Prerequisites: [`cardano-init doctor`](https://github.com/input-output-hk/cardano-init) (aiken 1.1.24, just, Node >= 22,
`@bloxbean/yaci-devkit` for the devnet).

```bash
just test                    # Aiken tests, blueprint, vitest, then a throwaway Yaci devnet with the end-to-end run
just test-on-chain           # Aiken only (seconds)
just test-off-chain          # vitest only; the devnet e2e skips without a devnet
```

CLI against preprod (key-free Koios, no API key needed) or a devnet (`just -f devnet/Justfile dev`). Put a wallet
mnemonic in `off-chain/.env.local` as `MNEMONIC=...` (gitignored), then:

```bash
cd off-chain
just status                                  # Settings value, stream policy and address, live streams
just settings-init 60000 50                  # launch Settings: 60 s apply delay, 50 bps fee
just stream-create <payee-addr> 20000000 600 # stream 20 ADA over 10 minutes
just stream-withdraw <stream-id>             # as the payee: take everything earned so far
just stream-cancel <stream-id>               # as the payer: payee gets what it earned, you get the rest
just pause | just unpause | just set-fee 25  # admin, through Settings propose -> apply
```

Off-chain API for frontends and other tools: [`off-chain/API.md`](off-chain/API.md).

## Repository layout

```
on-chain/    Aiken: validators/stream.ak (wrapper), lib/drip/stream.ak (logic), lib/drip/*.test.ak (tests)
off-chain/   MeshJS: src/stream.ts (codec, math, parts builders), src/settings.ts, src/cli.ts, API.md
devnet/      Yaci DevKit integration (from cardano-init)
blueprint/   CIP-57 blueprint, the on-chain -> off-chain contract (committed: it pins the deployed script)
spec/        stream.md (protocol + security model), test-vectors.json (shared by both test suites)
scripts/     gen-vectors.mjs (renders the vectors into the Aiken test module)
```

## Limitations

- ContractsLibrary is pre-release and unaudited, and so is Drip. Preprod only.
- An ADA fee payout below min-ADA is raised to min-ADA by the builder and paid by the payee (about 1 ADA per withdraw
  when the fee is on); withdraw in larger amounts, or set the fee to 0. A future version can accumulate fees in the
  stream UTxO.
- One stream per Create transaction (several streams can be withdrawn or cancelled together).
- A smart-wallet payer's `payer_address` must be a plain address: an output without the wallet NFT at the wallet
  address is unspendable.
