import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    // No test may put a real notification on screen; notify tests pass their own env.
    // None may send a usage report either; reporting is on unless turned off.
    env: { D2L_NOTIFY: "0", D2L_ANONYMOUS_TELEMETRY: "false" },
    environment: "node",
    setupFiles: ["tests/setup/ledger-isolation.ts", "tests/setup/no-usage-reports.ts", "tests/setup/memory-version-cache.ts"],
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/auth-cli.ts", "src/index.ts"],
    },
  },
});
