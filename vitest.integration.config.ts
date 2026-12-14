import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

const envFile = new URL(".env.integration", import.meta.url);
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    passWithNoTests: true,
    fileParallelism: false,
    // Every run is bounded by its own time budget; this only backstops a hung teardown.
    testTimeout: 900_000,
    hookTimeout: 60_000,
  },
});
