import { defineConfig } from "vite";

// In dev, everything backend-shaped goes to the local Fikey relay
// (apps/relay), which enforces the RPC method whitelist and hosts the
// faucet. In production the relay serves this app's build output itself
// (APP_DIST), so all paths are same-origin and no proxy is involved.
const RELAY_URL = "http://127.0.0.1:8790";

export default defineConfig({
  build: { target: "es2022" },
  server: {
    port: 5174,
    proxy: {
      "/rpc-receiver": { target: RELAY_URL, changeOrigin: true },
      "/ckb-rpc": { target: RELAY_URL, changeOrigin: true },
      "/rpc": { target: RELAY_URL, changeOrigin: true },
      "/api": { target: RELAY_URL, changeOrigin: true },
    },
  },
});
