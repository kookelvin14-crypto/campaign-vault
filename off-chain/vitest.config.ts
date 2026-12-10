import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The devnet integration tests share one local chain and faucet.
    fileParallelism: false,
  },
});
