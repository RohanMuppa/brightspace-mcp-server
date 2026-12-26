// Real published-package recovery with isolated browser/config directories.
// Run via npm so its own npm-cli path is available on Windows without a shell.
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const T0=performance.now(); const at=(what)=>console.log(`@@ ${what} ${((performance.now()-T0)/1000).toFixed(1)}`);
const root = await mkdtemp(join(tmpdir(), "brightspace-install-smoke-"));
const env = { ...process.env, HOME: root, USERPROFILE: root, D2L_NO_UPDATE_CHECK: "true", D2L_ANONYMOUS_TELEMETRY: "false" };
/** What a Node process prints, with the browsers in a folder of their own. It fails when the process does. */
async function run(args, browsers = "browsers") {
  const { stdout } = await promisify(execFile)(process.execPath, args, { env: { ...env, PLAYWRIGHT_BROWSERS_PATH: join(root, browsers) }, timeout: 600_000 });
  return stdout;
}
/**
 * Windows keeps a folder locked for a moment after a browser that ran from it
 * exits, and a rename then fails with EPERM or EBUSY. Retry briefly, as
 * rmSync's maxRetries does, rather than fail the run on that lag.
 */
async function renameWhenFree(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error?.code) || attempt >= 40) throw error;
      await new Promise((done) => setTimeout(done, 250));
    }
  }
}
function npm(args) {
  return run([process.env.npm_execpath ?? join(dirname(process.execPath), ...(process.platform === "win32" ? ["node_modules"] : ["..", "lib", "node_modules"]), "npm", "bin", "npm-cli.js"), ...args]);
}
try {
  const packed = JSON.parse(await npm(["pack", "--ignore-scripts", "--json", "--pack-destination", root]));
  at("packed");
  const metadata = Array.isArray(packed) ? packed[0] : packed["brightspace-mcp-server"];
  console.log("Installing the packed package in an isolated directory...");
  await npm(["install", "--prefix", root, "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", join(root, metadata.filename)]);
  at("installed");
  const pkg = join(root, "node_modules", "brightspace-mcp-server");
  const entry = join(pkg, "build", "index.js");
  await mkdir(join(root, ".codex"));
  const config = join(root, ".codex", "config.toml");
  await writeFile(config, "# client config must remain untouched\n");
  const moduleUrl = pathToFileURL(join(pkg, "build", "utils", "browser-install.js")).href;
  const playwright = createRequire(join(pkg, "package.json")).resolve("playwright");

  // Each downloads Chromium, so the two run at the same time. Both must end before the folder is removed.
  console.log("Verifying the packaged postinstall, and automatic recovery without a browser cache...");
  const repaired = async (browsers) => { assert.equal(JSON.parse(await run([entry, "repair", "--json"], browsers)).ok, true); at(`repair ${browsers}`); };
  const checks = await Promise.allSettled([
    // Explicitly exercise the shipped postinstall even when npm policy disables it.
    run([join(pkg, "scripts", "install-browser.cjs")], "browsers").then(() => at("postinstall done")).then(() => process.env.LAB_CHAIN && repaired("browsers")),
    // A separate process ensures Playwright reads the isolated browser path.
    run(["--input-type=module", "-e", `
      const { launchWithBrowserRecovery } = await import(${JSON.stringify(moduleUrl)});
      const { chromium } = (await import(${JSON.stringify(pathToFileURL(playwright).href)})).default;
      const browser = await launchWithBrowserRecovery(() => chromium.launch({ headless: true }));
      await browser.close();
    `], "recovered-browsers").then(() => at("recovery done")).then(() => process.env.LAB_CHAIN && repaired("recovered-browsers")),
  ]);
  for (const { reason } of checks) if (reason) throw reason;
  if (!process.env.LAB_CHAIN) for (const browsers of ["browsers", "recovered-browsers"]) await repaired(browsers);
  assert.equal(await readFile(config, "utf8"), "# client config must remain untouched\n");

  const dependency = dirname(createRequire(join(pkg, "package.json")).resolve("playwright/package.json"));
  await renameWhenFree(dependency, join(root, "pruned-playwright-code"));
  const damaged = spawnSync(process.execPath, [entry, "repair", "--json"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(damaged.status, 1);
  assert.match(JSON.parse(damaged.stdout).message, /npm install --prefix/);
  at("checked");
  console.log("PASS: packaged postinstall, cache recovery, idempotent repair, missing dependency diagnosis, unchanged client configuration.");
} finally {
  // Only the unique test directory created above can be removed.
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
at("removed");
