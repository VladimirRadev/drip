import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const koios = {
  target: "https://preprod.koios.rest",
  changeOrigin: true,
  rewrite: (path: string) => path.replace(/^\/koios/, "/api/v1"),
};

// The Mesh / cardano-sdk stack expects Node's Buffer, process and crypto globals.
// drip-off-chain is a symlink to ../off-chain with its own node_modules: dedupe
// makes both sides share one copy of Mesh core and the contracts library.
export default defineConfig({
  plugins: [react(), nodePolyfills({ globals: { Buffer: true, process: true, global: true } })],
  resolve: {
    dedupe: ["@meshsdk/core", "@contracts-library/meshjs"],
  },
  // Same-origin Koios: its responses carry no Access-Control-Allow-Origin (see src/drip.ts).
  server: { proxy: { "/koios": koios } },
  preview: { proxy: { "/koios": koios } },
  build: { target: "es2022", chunkSizeWarningLimit: 8000 },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
