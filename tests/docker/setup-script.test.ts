import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * docker/setup.sh without Docker: the secrets, .env and the rules about
 * never printing a secret. Building and starting the image is checked by
 * hand (docs/internals/architecture.md#docker-image). POSIX sh only, so not
 * on Windows.
 */

const SCRIPT = resolve("docker/setup.sh");

describe.skipIf(process.platform === "win32")("docker/setup.sh", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bs-docker-setup-"));
    mkdirSync(join(dir, "docker"));
    copyFileSync(SCRIPT, join(dir, "docker", "setup.sh"));
    writeFileSync(join(dir, "compose.yaml"), "services: {}\n");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // stdout is a pipe here, never a terminal, as it is for an AI agent.
  const run = (...args: string[]) => spawnSync("sh", [join(dir, "docker", "setup.sh"), ...args], { encoding: "utf8", cwd: tmpdir() });
  const read = (name: string) => readFileSync(join(dir, name), "utf8");

  it("creates both secrets once, readable by the container, in a private folder", () => {
    const first = run("--tudelft", "--no-start", "--timezone", "Europe/Amsterdam");
    expect(first.status, first.stderr).toBe(0);
    const token = read("secrets/http_token").trim();
    const keyring = read("secrets/keyring_password").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(keyring).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toBe(keyring);
    expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "secrets/http_token")).mode & 0o777).toBe(0o644);
    // Never printed.
    expect(first.stdout + first.stderr).not.toContain(token);
    expect(first.stdout + first.stderr).not.toContain(keyring);

    const again = run("--no-start");
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("secrets/keyring_password kept");
    expect(read("secrets/http_token").trim()).toBe(token);
    expect(read("secrets/keyring_password").trim()).toBe(keyring);
  });

  it("writes the time zone and HTTPS settings to .env and keeps the rest", () => {
    writeFileSync(join(dir, ".env"), "D2L_HTTP_ALLOWED_HOSTS=old.example.com\nTZ=UTC\n");
    const result = run("--no-start", "--timezone", "Europe/Amsterdam", "--domain", "MCP.Example.com");
    expect(result.status, result.stderr).toBe(0);
    const env = read(".env");
    expect(env).toContain("D2L_HTTP_ALLOWED_HOSTS=old.example.com\n");
    expect(env.match(/^TZ=.*$/gm)).toEqual(["TZ=Europe/Amsterdam"]);
    expect(env).toContain("MCP_DOMAIN=mcp.example.com\n");
    expect(env).toContain("COMPOSE_FILE=compose.yaml:compose.https.yaml\n");
  });

  it("defaults to UTC and says so", () => {
    const result = run("--no-start");
    expect(result.status, result.stderr).toBe(0);
    expect(read(".env")).toContain("TZ=UTC\n");
    expect(result.stdout).toContain("--timezone");
  });

  it("shows the token only to a terminal", () => {
    run("--no-start");
    const shown = run("--show-token");
    expect(shown.status).toBe(1);
    expect(shown.stdout).toBe("");
    expect(shown.stderr).toContain("only in a terminal");
    expect(shown.stderr).not.toContain(read("secrets/http_token").trim());
  });

  it("refuses bad input before changing anything", () => {
    for (const args of [
      ["--domain", "https://mcp.example.com/mcp"],
      ["--timezone", "Mars/Olympus Mons"],
      ["--tudelft", "--purdue"],
      ["--tudelft", "--url", "https://x.example"],
      ["--username=alice"],
      ["stray"],
      ["--username"],
    ]) {
      const result = run("--no-start", ...args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toMatch(/Error: /);
    }
    expect(() => statSync(join(dir, "secrets"))).toThrow();
  });

  it("says there is nothing to manage before setup", () => {
    for (const action of ["--show-token", "--new-token", "--disconnect-apps"]) {
      const result = run(action);
      expect(result.status, action).toBe(1);
      expect(result.stderr, action).toContain("Set it up first");
    }
  });
});
