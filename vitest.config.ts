import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [{
    // The dashboard Worker imports its queries as text, as Wrangler's Text rule does.
    name: "sql-as-text",
    enforce: "pre",
    transform: (code, id) => id.endsWith(".sql") ? `export default ${JSON.stringify(code)};` : undefined,
  }],
  test: {
    globals: true,
    // No test may put a real notification on screen; notify tests pass their own env.
    // None may send a usage report either; reporting is on unless turned off.
    env: { D2L_NOTIFY: "0", D2L_ANONYMOUS_TELEMETRY: "false" },
    environment: "node",
    // Test files share processes, and fresh-process.ts makes the process like a new one for each of them.
    isolate: false,
    sequence: { setupFiles: "list" },
    setupFiles: ["tests/setup/fresh-process.ts", "tests/setup/ledger-isolation.ts", "tests/setup/git-isolation.ts", "tests/setup/no-usage-reports.ts", "tests/setup/memory-version-cache.ts", "tests/setup/busy-machine.ts"],
    include: ["tests/**/*.test.ts"],
    // The usual 5 seconds are too short for a test that starts processes on a busy machine.
    // Why 30 on Windows: a cold first import can stall there for several seconds, and two
    // 20 ms tests that did so blocked the 8.3.6 publish (2026-12-22).
    testTimeout: process.platform === "win32" ? 30_000 : 15_000,
    // The CI machines have 3 or 4 cores. Many tests wait for a process or a timer, so more workers
    // than cores finish sooner. 10 took longer: on Windows and macOS for all tests, on Linux for the
    // ones of a usual pull request (2026-12-26).
    // Only a failed test's output is worth reading there.
    // Compiled files are not kept: ci.yml saves node_modules, and they ignore a changed tsconfig.json.
    ...(process.env.CI ? { maxWorkers: process.platform === "linux" ? 8 : 6, silent: "passed-only" as const, fsModuleCache: false } : {}),
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/auth-cli.ts", "src/index.ts"],
    },
  },
});
