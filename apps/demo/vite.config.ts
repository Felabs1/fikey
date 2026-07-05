import { defineConfig } from "vite";

// Dev-only workaround for calling the Fiber node's JSON-RPC endpoint
// directly from browser JS: the node doesn't send CORS headers (and likely
// doesn't handle the OPTIONS preflight at all), so the browser blocks the
// request outright. Proxying through Vite keeps the request same-origin
// from the browser's perspective; Vite forwards it server-side, where CORS
// doesn't apply. See docs/RESEARCH.md - this isn't a fix for production,
// just for local `pnpm --filter demo dev` testing.
const FIBER_NODE_RPC_URL = "http://127.0.0.1:8227"; // TODO: confirm default fnn RPC port/URL
const FIBER_NODE_RPC_RECEIVER_URL = "http://127.0.0.1:8237"; // TODO: confirm default fnn RPC receiver port/URL

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/rpc-receiver": {
        target: FIBER_NODE_RPC_RECEIVER_URL,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/rpc-receiver/, ""),
      },
      "/rpc": {
        target: FIBER_NODE_RPC_URL,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/rpc/, ""),
      },
    },
  },
});
