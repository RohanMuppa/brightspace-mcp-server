// Usage reports are on by default, so the suite turns them off with
// D2L_ANONYMOUS_TELEMETRY (vitest.config.ts) and this blocks the collector for
// a test that turns them on in-process. It imports nothing from src/, like
// ledger-isolation.ts; tests/utils/no-real-reports.test.ts checks the address.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname.endsWith(".workers.dev")) throw new Error("Tests must never send a real usage report");
  return realFetch(input, init);
};
