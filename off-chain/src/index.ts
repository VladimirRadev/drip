// Library entry point: the framework-agnostic core, importable from a backend
// or a frontend:
//
//   import { createStreamParts, withdrawParts, ProtocolSettings } from "drip-off-chain";
//
// Node-only helpers (reading .env, building a wallet from a mnemonic,
// persisting the Settings deployment) live behind "drip-off-chain/node" so
// they never reach a browser bundle.
export * from "./stream.js";
export * from "./settings.js";
export * from "./treasury.js";
