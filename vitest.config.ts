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
    env: { D2L_NOTIFY: "0" },
    environment: "node",
    setupFiles: ["tests/setup/ledger-isolation.ts", "tests/setup/memory-version-cache.ts"],
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/auth-cli.ts", "src/index.ts"],
    },
  },
});
