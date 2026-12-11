# Drip frontend

The web app for Drip: create a payment stream, watch it accrue every 100 ms, withdraw as the payee, cancel as the payer
with an exact preview of the split, and read the protocol Settings. Vite + React + MeshJS 2.0.1 on Cardano **Preprod**.

**Live:** https://drip-streams.netlify.app (demo data without a wallet: https://drip-streams.netlify.app/?demo).

![Streams](docs/streams.png)

| Screen | Screenshot |
|---|---|
| Streams, connected payee and payer (live preprod data) | [`docs/streams.png`](docs/streams.png), phone width: [`docs/streams-mobile.png`](docs/streams-mobile.png) |
| Cancel preview: payee share, fee, min-ADA top-up, network fee, refund | [`docs/cancel.png`](docs/cancel.png) |
| New stream form with summary | [`docs/create.png`](docs/create.png) |
| Protocol Settings (fee, pause, pending change, admin actions) | [`docs/protocol.png`](docs/protocol.png) |
| Demo data (`?demo`, no wallet needed) | [`docs/demo.png`](docs/demo.png) |

## End-to-end on Preprod with Lace

Run on 11 Dec 2026 with Lace 2.5.2 in Chrome, through this app:

| Step | Transaction |
|---|---|
| Withdraw 0.65 tADA from a 1,000 tADA stream (payee) | [`6510e5fe…f1142c`](https://preprod.cardanoscan.io/transaction/6510e5fe0d7f9456b5c4b80a6dde584914715840a57d52a05323e7ea6ef1142c) |
| Create a 10 tADA, 1-hour stream (payer) | [`6a87c690…ca5584`](https://preprod.cardanoscan.io/transaction/6a87c6903757b7537b1e93cc21425e43b92c0aa1616d96f4f583585f59ca5584) |
| Cancel it after about 20 minutes (payer) | [`81bf3c3a…aed979`](https://preprod.cardanoscan.io/transaction/81bf3c3a35853bd2923cc63668bce5a514f3401b7d2fe3520fc97061edaed979) |

Two things this run taught the app:

- **Small payouts cost more than they pay.** Every payout output must hold the ledger minimum (about 1.16 ADA), so a
  0.5% fee of a few lovelace is topped up to 1.16 ADA by whoever builds the transaction. The Withdraw card shows the
  wallet's net gain and warns when it is negative; the Cancel dialog subtracts the top-ups and the network fee.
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
- **Cancel preview** computes the split at the transaction's validity *end*, exactly as the validator does, so the
  payee's share shown is what the payee gets.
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
