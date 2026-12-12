import { defineConfig } from "vitest/config";

// Long-running tests run against local fakes only. They are excluded from the default
// suite and from CI; run them with `npm run test:stress`.
export default defineConfig({
  test: {
    include: ["tests/stress/**/*.test.ts"],
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
