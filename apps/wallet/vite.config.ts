import { defineConfig } from "vite";

// The keychain runs at its own origin (dev: :5175, distinct from the game's
// :5174) so the browser isolates its localStorage/keys from any embedding
// game. All backend-shaped calls go to the Fikey relay (apps/relay), which
// enforces the RPC whitelist. In production the relay serves the built
// wallet too, so these become same-origin.
const RELAY_URL = "http://127.0.0.1:8790";

export default defineConfig({
  build: { target: "es2022" },
  server: {
    port: 5175,
    proxy: {
      "/rpc-receiver": { target: RELAY_URL, changeOrigin: true },
      "/ckb-rpc": { target: RELAY_URL, changeOrigin: true },
      "/rpc": { target: RELAY_URL, changeOrigin: true },
      "/api": { target: RELAY_URL, changeOrigin: true },
    },
  },
});
