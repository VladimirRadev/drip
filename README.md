# Drip: per-second payment streams on Cardano

**Team:** Vladimir Radev (solo) · Cardano DevX Hackathon 2026 · built with `cardano-init` 0.6.1 and IOG's
ContractsLibrary v0.2.0 (Aiken + MeshJS) · deployed on **preprod**

**Live app:** https://drip-streams.netlify.app (preprod; connect a CIP-30 wallet such as Lace set to Preprod, or open
https://drip-streams.netlify.app/?demo to look around without one). Frontend docs: [`frontend/README.md`](frontend/README.md).

**Demo video (1:52):** https://youtu.be/DyiyqTMdLOY (the live app on Preprod with Lace: create, withdraw and cancel, the
withdraw and the cancel shown on Cardanoscan).

**Business pitch:** [`pitch/drip-pitch.pdf`](pitch/drip-pitch.pdf) (12 slides; source [`pitch/drip-pitch.html`](pitch/drip-pitch.html)).

A payer locks ADA (or one native token) for a payee over a time window `[start, end]`. The payee's balance grows every
second and the payee withdraws whatever has accrued, whenever it wants. The payer can cancel at any time: in **one
transaction** the payee receives everything earned up to that moment and the payer gets the rest back. A protocol fee
(basis points, capped at 1% on-chain) and a pause switch live in a ContractsLibrary **Settings** UTxO. The payer is a
`Credential`: a key, or any script that authorizes with a withdraw-0 (the repo ships a 2-of-3 smart-wallet payer). The
payee is a key, or a script credential that receives at a key address (see Limitations).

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
  ST -- "Withdraw (payee, lower bound):<br/>earned - withdrawn, fee held in the stream" --> E
  ST -- "whole fee, once, when the stream closes" --> F
  ST -- "Cancel (payer, upper bound):<br/>payee share + fee tagged, NFT burned" --> E
  ST -- rest + deposit --> P
```

- One Aiken **multivalidator** `stream` (mint + spend share one hash): `on-chain/validators/stream.ak` is a thin
  wrapper over `on-chain/lib/drip/stream.ak`, the same split as the library's own validators.
- Each stream is an NFT-threaded UTxO: NFT name `stream_id = blake2b_256(cbor(seed))`, value exactly
  `NFT + (total - withdrawn + fee_of(withdrawn)) of the asset + deposit lovelace`, nothing else.
- The fee is taken on the cumulative amount withdrawn and stays inside the stream UTxO; it is paid once, when the
  stream closes. A partial withdraw therefore has no fee output and costs the payee no extra min-ADA.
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
| Skip, shorten, misdirect or untag the fee; take the held fee; fee above 1% or below 0 | rejected |
| Dodge the fee by splitting withdrawals below the rounding floor | impossible: the fee is on the cumulative amount |
| Payer names the payee's key but sends the cancel share to its own address | rejected on Create |
| Malformed addresses (wrong hash length, pointer stake credential) | rejected on Create |
| Pause traps earned money | impossible: pause blocks Create only |
| Admin raises the fee of a live stream, or closes Settings to freeze streams | impossible: fee terms are in the datum, Withdraw and Cancel never read Settings |

**Tests:** 126 Aiken tests (122 unit + 4 property-based with `aiken-lang/fuzz`; every attack is a named test that
changes exactly one thing of a valid transaction), 65 vitest tests (shared vectors, codec, builders) and two Yaci
devnet end-to-end tests: (1) create, partial withdraw with no fee output, pause, refused create, final withdraw with
burn, whole fee and deposit refund, cancel while paused; (2) a 2-of-3 smart wallet funds a stream, a cancel with one signature is refused, a cancel with
two signatures pays the payee and returns the rest into the wallet. A mutation run (12 Dec) disabled each of 43 validator
conditions in turn: 39 are caught by named tests; the other 4 cannot fail by construction and are listed in the spec.

**Checked and sound** (independent review of 12 Dec, read-only, on the deployed code):
- one-shot stream NFT: seed spent, exact mint, a single output at `Script(own)` with the exact value, an inline datum
  and no reference script;
- the NFT never leaves the script: a partial withdraw keeps it at the same full address, the final withdraw and the
  cancel burn it, and `Burn` accepts only -1;
- spending needs exactly one own-policy token;
- the continuing output has the full datum equal except `withdrawn`, the exact value and the same address, stake
  credential included;
- double satisfaction is blocked by `stream_id` tags with per-address sums;
- Withdraw uses the finite lower bound, Cancel the finite upper bound, and infinite bounds are rejected;
- `earned` is floored, monotone and capped at `total`; `amount > 0`, `withdrawn + amount <= earned`, `due >= 0`;
- the 100 bps fee cap is on-chain, and the fee terms are copied into the datum at Create, equal to Settings (an admin
  cannot change a live stream); pause blocks Create only;
- key authorization is a signature, script authorization a withdrawal of that credential; the payee cannot cancel and
  the payer cannot withdraw;
- `treasury_auth` counts distinct members through the library's M-of-N, finds Settings by its NFT, accepts only
  registration and fails other purposes;
- the datum has no lists; `.env` holds only `CARDANO_NETWORK`.

**Fixed after that review** (one script-hash change, redeployed):
1. A payer could name the payee's key but set `payee_address` to its own address, so a cancel paid the payee's share
   to the payer. Create now requires a key payee's `payee_address` to belong to that key.
2. Each withdraw paid the fee in its own output, which needs about 1.16 ADA of min-ADA: a 0.65 tADA withdraw at 50 bps
   cost the payee about 1.16 ADA. The fee now stays inside the stream UTxO and is paid once, when the stream closes.
3. The per-withdraw fee was floored per withdraw, so many small withdrawals paid no fee. It is now taken on the
   cumulative amount.
4. Create now rejects addresses whose hashes are not 28 bytes and pointer stake credentials.
5. A test passed for the wrong reason (`final_withdraw_without_burn_keeping_nft_fails` also omitted the deposit
   refund); it now fails only on the missing burn, and the mutant that disables the burn check is caught by it.
6. Added `create_with_negative_fee_fails`; the final-withdraw deposit refund is raised to min-ADA; the builders refuse a
   script `payee_address`; the smart-wallet refund note below was corrected.

**Re-review of the fixes** (same independent reviewer, 12 Dec, second pass on the diff `0c0e120..132e721`): clean,
value accounting exact, and 11 of 11 new mutants caught.

## Preprod deployment

Redeployed on 12 Dec 2026 after the security review (new stream script hash; the Settings NFT is unchanged because its
parameters did not change). The live app at https://drip-streams.netlify.app runs against these ids.

| What | Value |
|---|---|
| Settings NFT policy | `e1d5abab286ff1e73d90d5e1878247674aab85ca23f32a1021cd898d` (seed `70173a7c…e611#0`, fee 50 bps, apply delay 60 s) |
| Stream policy = script hash | `14cc54086d1c51c2d9dd8e74b8a75e68870c63f2f07776465f0874f7` |
| Stream address | `addr_test1wq2vc4qgd5w9rskemk88fw98te5gwrrr7tc8wajxtuy8facfqkkzh` |
| Deployment file | [`off-chain/settings.preprod.json`](off-chain/settings.preprod.json) (everything else derives from it and `blueprint/plutus.json`) |

Real transactions, deployer wallet to user wallet (12 Dec 2026, Sofia time 00:44 to 00:52):

| Step | Transaction |
|---|---|
| Launch Settings (11 Dec, kept) | [`8c5fb899…a0b2`](https://preprod.cardanoscan.io/transaction/8c5fb8996d66a69a2bd4b6bb14c006f04bbe2e79c0c671ddf1de66f00e7ea0b2) |
| Create a 1,000 tADA stream over 14 days, live until 26 Dec 00:44 Sofia, for judges and the app | [`f7af8636…5392`](https://preprod.cardanoscan.io/transaction/f7af8636c86892e3bb93b5b0fc47c7e3cd394bc908d425c04b33165679095392) |
| Create a 20 tADA stream over 10 minutes | [`84d64975…6802`](https://preprod.cardanoscan.io/transaction/84d64975d59dbd075006c84688104f4a123dced5ce8e95f8da59c32c84d36802) |
| Create a 5 tADA stream over 2 minutes | [`6f4d7584…2b65`](https://preprod.cardanoscan.io/transaction/6f4d7584b913fd5af1f73bbe80ba738bebf41f12f9866eb68111f9c4f6aa2b65) |
| Payee withdraws 3.133333 from the 20 tADA stream: gets 3.117667, the 0.015666 fee stays in the stream, **no fee output** | [`20072402…08c6`](https://preprod.cardanoscan.io/transaction/20072402b1469c1c546f088bb44391a9aa179c6f60636e3b3a675670191d08c6) |
| Payee withdraws 4.375 from the 5 tADA stream: gets 4.353125, **no fee output** | [`5240359b…772f`](https://preprod.cardanoscan.io/transaction/5240359b7f86d36ece98232c7625ebd6c6a29dbe6a6fe35a5bb1bffb1d8d772f) |
| Payer cancels the 20 tADA stream: payee 7.097666, whole fee 0.051333 paid once (raised to min-ADA), payer the rest | [`07c1e355…9103`](https://preprod.cardanoscan.io/transaction/07c1e3551b28189dfc1553484897894f13fe62a98b3da01ab3dc1df11cb69103) |
| Payee takes the rest of the 5 tADA stream: NFT burned, whole fee 0.025 paid once, deposit 2.78944 refunded | [`2d278412…6815`](https://preprod.cardanoscan.io/transaction/2d2784127f0f846eb4bbcdc01b0b63eec519d7e6d7231300ff73a38b0dfc6815) |

The first deployment (stream script `ec5771a4…`, 11 Dec) was closed out: its last stream, the 1,000 tADA one, was
cancelled in [`f0af4547…bb1d`](https://preprod.cardanoscan.io/transaction/f0af454716a22c2b7f726253d9ea3ad2b8167b3510bd2eba2a1f6f573a7abb1d) (payee 13.471491; its 0.067695 fee needed a 1.155 tADA output, the cost the
redesign removes). No UTxO remains at the old script address.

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
- The fee is paid once per stream. When that payout (or a deposit refund) is below min-ADA, about 1.1 ADA, the builder
  raises it to min-ADA, paid by whoever closes the stream: the payee on the final withdraw, the payer on cancel.
- `payee_address` must be a key address. A cancel pays the payee with an inline datum, and a script address (for
  example a smart wallet, which spends only UTxOs that hold its NFT) could lock that payout. The builders and the CLI
  refuse a script `payee_address`; the validator does not check it.
- A script payee's `payee_address` cannot be bound on-chain (an address at the payee's own withdraw-0 script would
  lock the funds), so the payer picks that key address. A script payee must check `payee_address` before relying on
  the stream; the frontend shows a warning.
- A smart-wallet payer's cancel refund goes wherever the M-of-N cancel transaction sends it. The wallet's spending
  limits still bound what was streamed out, but its recipient allow-lists do not apply to the refund.
- A payee can make a pending cancel fail by withdrawing first; the payer rebuilds the cancel. Very large `start`/`end`
  values only delay the payer's own funds.
- One stream per Create transaction (several streams can be withdrawn or cancelled together).
- A smart-wallet payer's `payer_address` must be a plain address: an output without the wallet NFT at the wallet
  address is unspendable.
