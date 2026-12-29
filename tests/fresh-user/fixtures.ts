import { afterAll, afterEach, beforeAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CREDENTIAL_SERVICE,
  getSessionEncryptionKey,
  setStoredPassword,
  setStoredTotpUri,
} from "../../src/auth/credential-store.js";
import { accountSessionDirectory } from "../../src/utils/config.js";
import { createHarness, codexStdioEntry, treeState, writeFakeClis, type Harness } from "./harness.js";

export const BASE_URL = "https://purdue.brightspace.com";
export const USERNAME = "jdoe@example.edu";
export const PASSWORD = "hunter2-made-up-password";
export const TOTP = "otpauth://totp/Example:jdoe@example.edu?secret=JBSWY3DPEHPK3PXP&issuer=Example";
export const LITERAL_HEADER_SECRET = "Bearer made-up-literal-token-123";

export const DESKTOP_ENTRY = { command: "npx", args: ["-y", "brightspace-mcp-server@latest"] };
export const CLAUDE_USER_ENTRY = { type: "stdio", command: "npx", args: ["-y", "brightspace-mcp-server@latest"], env: { D2L_USERNAME: "${D2L_USERNAME}" } };
export const CLAUDE_LOCAL_ENTRY = { type: "stdio", command: "node", args: ["/opt/dev/brightspace/build/index.js"], env: {} };

let clis: string;
beforeAll(() => {
  clis = writeFakeClis();
});
afterAll(() => fs.rmSync(clis, { recursive: true, force: true }));

let harness: Harness | undefined;
afterEach(() => {
  if (harness) fs.rmSync(harness.root, { recursive: true, force: true });
  harness = undefined;
});

export function setup({ withClis = true }: { withClis?: boolean } = {}) {
  harness = createHarness(withClis ? clis : undefined);
  return harness;
}

/** A made-up maintainer setup with all apps registered and all three credentials saved. */
export async function seeded(options?: { withClis?: boolean }) {
  const h = setup(options);
  const desktopFile = path.join(h.home, ".config", "Claude", "claude_desktop_config.json");
  fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
  fs.writeFileSync(desktopFile, JSON.stringify({ mcpServers: { brightspace: DESKTOP_ENTRY, other: { command: "other-server" } }, theme: "dark" }, null, 2), { mode: 0o640 });

  const cursorFile = path.join(h.home, ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({ mcpServers: { brightspace: DESKTOP_ENTRY } }));

  h.writeCodexRegistry({ brightspace: codexStdioEntry("npx", ["-y", "brightspace-mcp-server@latest"]) });

  const projectDir = path.join(h.root, "projects", "brightspace-dev");
  const secretProjectDir = path.join(h.root, "projects", "with-secret");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(secretProjectDir, { recursive: true });
  fs.writeFileSync(h.claudeJsonPath, JSON.stringify({
    numStartups: 7,
    mcpServers: { brightspace: CLAUDE_USER_ENTRY, other: { command: "other" } },
    projects: {
      [projectDir]: { mcpServers: { brightspace: CLAUDE_LOCAL_ENTRY }, allowedTools: [] },
      [secretProjectDir]: { mcpServers: { brightspace: { type: "http", url: "https://mcp.example.edu/mcp", headers: { Authorization: LITERAL_HEADER_SECRET } } } },
    },
  }, null, 2));

  const configFile = path.join(h.home, ".brightspace-mcp", "config.json");
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configFile, JSON.stringify({ baseUrl: BASE_URL, username: USERNAME }, null, 2), { mode: 0o600 });
  const savedTopics = path.join(h.home, ".brightspace-mcp", "saved-topics.json");
  fs.writeFileSync(savedTopics, "{}");

  const sessionRoot = path.join(h.home, ".d2l-session");
  const accountDir = accountSessionDirectory(sessionRoot, BASE_URL, USERNAME);
  fs.mkdirSync(path.join(accountDir, "logs"), { recursive: true });
  const sessionKey = (await getSessionEncryptionKey(accountDir, h.backend)).toString("hex");
  fs.writeFileSync(path.join(accountDir, "session.json"), "{\"version\":2,\"made\":\"up\"}");
  fs.writeFileSync(path.join(accountDir, "auth-status.json"), "{}");

  await setStoredPassword(BASE_URL, USERNAME, PASSWORD, h.backend);
  await setStoredTotpUri(BASE_URL, USERNAME, TOTP, h.backend);

  return {
    h, desktopFile, cursorFile, configFile, savedTopics, sessionRoot, accountDir,
    projectDir, secretProjectDir, sessionKey,
    desktopBytes: fs.readFileSync(desktopFile),
    configBytes: fs.readFileSync(configFile),
    codexBefore: h.codexRegistry(),
    claudeBefore: h.claudeJson(),
  };
}

/** Everything a run could change, for "changed nothing" checks. */
export function world(h: Harness) {
  return {
    home: treeState(h.home),
    claude: treeState(path.dirname(h.claudeJsonPath)),
    codex: h.codexRegistry(),
    secrets: [...h.backend.entries.entries()].sort(),
  };
}

export function mainServiceEntries(h: Harness): number {
  return h.backend.services().filter((s) => s === CREDENTIAL_SERVICE).length;
}
