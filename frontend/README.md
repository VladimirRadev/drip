# Drip frontend

The web app for Drip: create a payment stream, watch it accrue every 100 ms, withdraw as the payee, cancel as the payer
with an exact preview of the split, and read the protocol Settings. Vite + React + MeshJS 2.0.1 on Cardano **Preprod**.

**Live:** https://drip-streams.netlify.app (demo data without a wallet: https://drip-streams.netlify.app/?demo).

**Demo video (1:52):** https://youtu.be/DyiyqTMdLOY, recorded on this app with Lace on Preprod on 12 Dec 2026.

![Streams](docs/streams.png)

| Screen | Screenshot |
|---|---|
| Streams, connected payee and payer (live preprod data) | [`docs/streams.png`](docs/streams.png), phone width: [`docs/streams-mobile.png`](docs/streams-mobile.png) |
| Cancel preview: payee share, fee, min-ADA top-up, network fee, refund | [`docs/cancel.png`](docs/cancel.png) |
| New stream form with summary | [`docs/create.png`](docs/create.png) |
| Protocol Settings (fee, pause, pending change, admin actions) | [`docs/protocol.png`](docs/protocol.png) |
| Demo data (`?demo`, no wallet needed) | [`docs/demo.png`](docs/demo.png) |

## End-to-end on Preprod with Lace

Run on 12 Dec 2026 against the redeployed contracts (stream policy `14cc5408…74f7`), with Lace 2.5.2 in Chrome,
through this app:

| Step | Transaction |
|---|---|
| Withdraw 1.785 tADA from the 1,000 tADA judges' stream (payee): one output to the payee, no fee output | [`0df74cd5…f5b777`](https://preprod.cardanoscan.io/transaction/0df74cd5fdb95c17318651b65ab9710d190c12fe80053d8af13aca52eaf5b777) |
| Create a 10 tADA, 1-hour stream (payer) | [`2aef655b…2c9812`](https://preprod.cardanoscan.io/transaction/2aef655b0f132c0c45625ab7336cffff408481694d1b30d3810157c27b2c9812) |
| Cancel it a few minutes later (payer) | [`4b9f7063…57bcc7`](https://preprod.cardanoscan.io/transaction/4b9f7063fb9ac38a2386fa3d1a1ce244333cd72789965bed3b36178c6a57bcc7) |
| Cancel after the preview fix: the dialog showed "Payee receives 3.603365" and the payee output is 3,603,365 lovelace; the fee output is the 18,107 fee topped up to the ledger minimum | [`9a97cbb6…70dab6`](https://preprod.cardanoscan.io/transaction/9a97cbb6f20e4172ab33e7d21a7ce86cb6215a6664c7456796569e983b70dab6) |

The first run (11 Dec, retired contracts: [withdraw](https://preprod.cardanoscan.io/transaction/6510e5fe0d7f9456b5c4b80a6dde584914715840a57d52a05323e7ea6ef1142c),
[create](https://preprod.cardanoscan.io/transaction/6a87c6903757b7537b1e93cc21425e43b92c0aa1616d96f4f583585f59ca5584),
[cancel](https://preprod.cardanoscan.io/transaction/81bf3c3a35853bd2923cc63668bce5a514f3401b7d2fe3520fc97061edaed979))
taught the app two things:

- **Small payouts cost more than they pay.** Every payout output must hold the ledger minimum (about 1.16 ADA). On the
  old contracts each withdraw paid its 0.5% fee as its own output, so a withdraw of 0.65 tADA left the payee 0.945 tADA
  poorer. Since the redeploy the fee stays in the stream and is paid once when it closes: the withdraw above has no fee
  output. The Withdraw card shows the wallet's net gain; the Cancel dialog subtracts the min-ADA top-ups the payer
  still pays on a close and the network fee.
- **Lace can list a UTxO it has already spent** for a minute after its own transaction. The builder then used it as
  collateral and the node refused the Cancel (`InsufficientCollateral`). Every builder now sees the wallet through
  `withoutSpent` in `src/drip.ts`, which drops UTxOs that Koios reports as spent.

## How it talks to the chain

- **Reads** go to [Koios](https://preprod.koios.rest) Preprod, which needs no API key, so no secret is ever shipped to the
  browser. Koios answers without an `Access-Control-Allow-Origin` header (checked 11 Dec 2026 on preprod, preview and
  mainnet), so a browser cannot read it cross-origin: the app calls the same-origin path `/koios/*`, which the Vite dev
  and preview servers (`vite.config.ts`) and Netlify (`public/_redirects`) forward to `https://preprod.koios.rest/api/v1/*`.
  Streams are found with one `credential_utxos` call on the stream validator's hash, so streams at any stake address
  are listed.
- **Only genuine streams are shown.** Anyone can send a UTxO with a fake datum to the script address, but only the
  validator can mint a stream NFT. A UTxO is displayed only when it holds exactly one NFT of the stream policy and a
  well-formed datum (`toStream` in `src/drip.ts`, tested).
- **Transactions** are built with Mesh's `TxBuilder` from the off-chain package's parts, then signed and submitted by the
  user's CIP-30 wallet (Lace, Eternl, ...). Validity bounds start from the chain's latest block time, not the local clock.
- **Cancel preview** computes the split at the transaction's validity *end*, exactly as the validator does, and the
  transaction is built with that same validity end (`cancelQuote` in `src/drip.ts`: the latest block's time + 5 min,
  re-read every 5 s while the dialog is open). The payee and fee amounts shown are what the transaction pays, to the
  lovelace. Before 12 Dec the preview used the local clock, which ran 38 s ahead of the latest block, and overstated
  the payee's share by that much accrual. Only the min-ADA top-up and the network fee remain estimates.
- `src/drip.ts` is the single seam to the chain and to `drip-off-chain` (`../off-chain`). Every chain read, datum decode
  and transaction build goes through it.

Why CIP-30 directly instead of `@meshsdk/react`: the latest `@meshsdk/react` (2.0.0-beta.2) pins a different Mesh line
(`@meshsdk/wallet` 2.0.0-beta.5, `@utxos/sdk`) than `@meshsdk/core` 2.0.1. Measured on this app, it grew the main bundle
from 1.1 MB to 8.0 MB gzipped and needed a libsodium override to build. Mesh 2's `TxBuilder` takes the CIP-30 api
object as payer, signer and submitter, so `src/wallet.ts` (about 120 lines) is all the wallet code needed.

## Run it

Node 22 or newer. The off-chain package must be built first: `drip-off-chain` resolves to `../off-chain/dist`, which
inlines the on-chain blueprint (`../blueprint/plutus.json`, written by `just build` at the repository root).

```bash
just build                 # repository root: Aiken blueprint, then the off-chain library
cd frontend
npm install
npm run dev                # http://localhost:5173
```

`npm run off-chain` installs and builds `../off-chain` on its own, for when only the frontend is being worked on.

Open `http://localhost:5173/?demo` to explore every screen with sample streams generated in the browser (labelled as
demo data; transactions are disabled there).

## Test and build

```bash
npm test                   # vitest: datum decoding, NFT filter, stream math, formatting, form validation
npm run build              # type-check, then the production bundle in dist/
```

## Deploy (Netlify)

The app is static (hash routing, no server). Either:

- **From a local build:** `npm run build`, then `npx netlify-cli deploy --dir dist --prod` (or drag `dist/` onto
  app.netlify.com/drop). `dist/_redirects` (copied from `public/`) sets up the `/koios/*` proxy; any other static host
  needs the same rewrite.
- **From the Git repository:** base directory `frontend`, build command `npm run off-chain && npm run build`, publish
  directory `frontend/dist`, environment `NODE_VERSION=22`. This needs `blueprint/plutus.json` in the repository, since
  Netlify has no Aiken.

## Configuration

The app reads the preprod Settings deployment from `../off-chain/settings.preprod.json` at build time (public data: the
Settings seed UTxO, the admin key hash and the apply delay); the stream validator, its policy id and the Settings
address are derived from it. Without that file the app builds anyway and says "Not deployed yet".

## Accessibility

Every control is reachable by keyboard, with a visible focus ring; form errors are tied to their fields
(`aria-invalid`, `aria-describedby`) and focus moves to the first one; the cancel confirmation is a native modal
`<dialog>`; transaction progress is announced through a polite live region; text contrast is at least 6.4:1 on every
surface; animations stop under `prefers-reduced-motion`.
