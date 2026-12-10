import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: {
    alias: {
      "campaign-vault-off-chain": path.resolve(__dirname, "../off-chain/src/index.ts"),
      crypto: path.resolve(__dirname, "node_modules/crypto-browserify"),
      stream: path.resolve(__dirname, "node_modules/stream-browserify"),
      events: path.resolve(__dirname, "node_modules/events"),
    },
  },
  server: { host: "0.0.0.0", port: 5173 },
});
