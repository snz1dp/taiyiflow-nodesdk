import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "tests/unit/**/*.test.ts",
      "tests/contract/**/*.test.ts",
      "tests/transport/**/*.test.ts",
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "html"],
      // A floor only: protocol, Hook, recovery, security and Worker cases must also trace to
      // their Python/Java counterparts.
      thresholds: { statements: 88, lines: 88, branches: 82, functions: 90 },
    },
  },
});
