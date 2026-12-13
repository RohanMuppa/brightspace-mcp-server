const { spawn, execFileSync } = require("node:child_process");
const { mkdtempSync, readdirSync, rmSync, statSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

function playwrightCliPath() {
  return join(dirname(require.resolve("playwright/package.json")), "cli.js");
}

// Playwright can go 10% of a download between messages, or stay silent for
// chunked responses. Check its private temp folder only when output goes quiet.
function downloadProgress(folder) {
  try {
    const files = [];
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const size = statSync(file, { throwIfNoEntry: false })?.size;
      if (size) files.push([file, size]);
    }
    // Playwright deletes each archive directory before starting the next one.
    // The parent timestamp records that progress even between two quiet checks.
    return files.length ? JSON.stringify(files) : statSync(folder).mtimeMs;
  } catch {
    return undefined;
  }
}

function stopInstaller(child) {
  // Kill Playwright's worker too, so it can't keep downloading after a timeout.
  try {
    if (child.pid && process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", timeout: 5000 });
    } else if (child.pid) {
      process.kill(-child.pid, "SIGKILL");
    } else child.kill("SIGKILL");
  } catch { child.kill("SIGKILL"); }
}

function runInstaller({ spawnImpl = spawn, execPath = process.execPath, timeoutMs = 120_000 }, cli, folder) {
  return new Promise((resolve) => {
    let lastProgress = statSync(folder).mtimeMs;
    const child = spawnImpl(execPath, [cli, "install", "chromium"], {
      stdio: ["ignore", "pipe", 2], detached: process.platform !== "win32",
      env: { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder },
    });
    const timer = setTimeout(() => {
      const progress = downloadProgress(folder);
      if (progress !== undefined && progress !== lastProgress) {
        lastProgress = progress;
        timer.refresh();
        return;
      }
      stopInstaller(child);
      finish({ ok: false, message: `Chromium installation timed out after ${timeoutMs / 1000} seconds without progress.` });
    }, timeoutMs);
    timer.unref();

    function report(chunk) {
      process.stderr.write(chunk);
      timer.refresh();
    }
    function cancel(signal) {
      stopInstaller(child);
      finish({ ok: false, message: `Chromium installation cancelled by ${signal}.` });
      if (!process.listenerCount(signal)) setImmediate(() => process.kill(process.pid, signal));
    }
    function finish(result) {
      clearTimeout(timer);
      child.stdout?.off("data", report);
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
      resolve(result);
    }
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    child.stdout?.on("data", report);
    child.once("error", (error) => finish({ ok: false, message: error.message }));
    child.once("close", (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      finish(code === 0 ? { ok: true } : { ok: false, message: `Playwright's installer exited with ${reason}.` });
    });
  });
}

// Playwright locks its shared cache across processes. Within this process,
// join the active download instead of spawning another CLI to wait on the lock.
const pending = new Map();
async function installChromium(options = {}) {
  try {
    const cli = options.cliPath ?? playwrightCliPath();
    const key = JSON.stringify([cli, options.execPath ?? process.execPath, process.env.PLAYWRIGHT_BROWSERS_PATH]);
    if (pending.has(key)) return await pending.get(key);
    const folder = mkdtempSync(join(tmpdir(), "brightspace-install-"));
    const result = runInstaller(options, cli, folder).finally(() => {
      pending.delete(key);
      try { rmSync(folder, { recursive: true, force: true }); } catch { /* Windows may still be closing the archive. */ }
    });
    pending.set(key, result);
    return await result;
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

module.exports = { installChromium, playwrightCliPath };

if (require.main === module) {
  installChromium().then(async (result) => {
    if (!result.ok) {
      console.error(`${result.message} Retry with brightspace-mcp-server repair after installation completes.`);
      process.exitCode = 1;
      return;
    }
    const browser = await require("playwright").chromium.launch({ headless: true, timeout: 30_000 });
    await browser.close();
  }).catch(() => {
    console.error("Chromium was downloaded but could not launch. Check operating system permissions and browser system dependencies.");
    process.exitCode = 1;
  });
}
