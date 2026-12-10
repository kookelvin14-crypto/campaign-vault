import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const koiosProxy = {
  "/koios": {
    target: "https://preprod.koios.rest",
    changeOrigin: true,
    rewrite: (requestPath: string) => requestPath.replace(/^\/koios/, "/api/v1"),
  },
};

export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: {
    alias: {
      "campaign-vault-off-chain": path.resolve(__dirname, "../off-chain/src/index.ts"),
      crypto: path.resolve(__dirname, "node_modules/crypto-browserify"),
      stream: path.resolve(__dirname, "node_modules/stream-browserify"),
      events: path.resolve(__dirname, "node_modules/events"),
      buffer: path.resolve(__dirname, "node_modules/buffer"),
    },
  },
  server: { host: "0.0.0.0", port: 5173, proxy: koiosProxy },
  preview: { host: "0.0.0.0", port: 5173, proxy: koiosProxy },
});
