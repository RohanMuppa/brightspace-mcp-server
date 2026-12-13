import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";

/**
 * writeFileSync is wrapped so one test can make a write fail the way a full
 * disk does: the bytes it was handed land somewhere, and then it throws.
 */
const fsHooks = vi.hoisted(() => ({
  failWrite: null as null | ((target: string | number, data: unknown) => never),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writeFileSync = (target: unknown, data: unknown, options?: unknown) => {
    if (fsHooks.failWrite) fsHooks.failWrite(target as string | number, data);
    return (actual.writeFileSync as (...args: unknown[]) => void)(target, data, options);
  };
  return { ...actual, default: { ...actual, writeFileSync }, writeFileSync };
});

const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const {
  SCHOOL_PRESETS, buildConfigToSave, configureMcpClient, inspectMcpClient, planQuestions, presetForArgv, readPasswordInput,
  registerWithClient,
} = await import("../../src/setup.js");
const { signInCommand, prepareCommand } = await import("../../src/utils/commands.js");
const { createSSOFlow } = await import("../../src/auth/sso-flow.js");
const { SunySSOFlow } = await import("../../src/auth/suny-sso.js");
const { TUDelftSSOFlow } = await import("../../src/auth/tudelft-sso.js");
const { LeidenSSOFlow } = await import("../../src/auth/leiden-sso.js");
const { WesternSSOFlow } = await import("../../src/auth/western-sso.js");
const { CunySSOFlow } = await import("../../src/auth/cuny-sso.js");
const { McgillSSOFlow } = await import("../../src/auth/mcgill-sso.js");
const { JaverianaSSOFlow } = await import("../../src/auth/javeriana-sso.js");
const { PurdueSSOFlow } = await import("../../src/auth/purdue-sso.js");
type AppConfig = import("../../src/types/index.js").AppConfig;

let workDir: string;
let configPath: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsp-setup-"));
  configPath = path.join(workDir, "claude_desktop_config.json");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  fsHooks.failWrite = null;
  vi.restoreAllMocks();
  fs.rmSync(workDir, { recursive: true, force: true });
});

const readConfig = () => JSON.parse(fs.readFileSync(configPath, "utf-8"));

describe("school presets", () => {
  it("resolves every shipped preset from its flag", () => {
    for (const [flag, expected] of Object.entries(SCHOOL_PRESETS)) {
      expect(presetForArgv(["node", "setup.js", `--${flag}`])).toBe(expected);
    }
    expect(presetForArgv(["node", "setup.js", "--WESTERN"])).toBe(SCHOOL_PRESETS.western);
  });

  it("finds the school flag anywhere, so --sign-in can come first", () => {
    expect(presetForArgv(["node", "index.js", "setup", "--sign-in", "--purdue"])).toBe(SCHOOL_PRESETS.purdue);
  });

  it("ignores flags that are not presets, including inherited object keys", () => {
    expect(presetForArgv(["node", "setup.js"])).toBeUndefined();
    expect(presetForArgv(["node", "setup.js", "--not-a-school"])).toBeUndefined();
    for (const inherited of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(presetForArgv(["node", "setup.js", `--${inherited}`])).toBeUndefined();
    }
  });

  it("gives every preset an https origin the auth layer can match", () => {
    for (const preset of Object.values(SCHOOL_PRESETS)) {
      const url = new URL(preset.baseUrl);
      expect(url.protocol).toBe("https:");
      expect(preset.baseUrl).toBe(url.origin);
    }
  });

  it("routes each preset's saved URL to the sign-in flow written for it", () => {
    const flowFor = (baseUrl: string) => createSSOFlow({ baseUrl } as AppConfig);

    expect(flowFor(SCHOOL_PRESETS.tudelft.baseUrl)).toBeInstanceOf(TUDelftSSOFlow);
    expect(flowFor(SCHOOL_PRESETS.leiden.baseUrl)).toBeInstanceOf(LeidenSSOFlow);
    expect(flowFor(SCHOOL_PRESETS.western.baseUrl)).toBeInstanceOf(WesternSSOFlow);
    expect(flowFor(SCHOOL_PRESETS.cuny.baseUrl)).toBeInstanceOf(CunySSOFlow);
    expect(flowFor(SCHOOL_PRESETS.mcgill.baseUrl)).toBeInstanceOf(McgillSSOFlow);
    expect(flowFor(SCHOOL_PRESETS.javeriana.baseUrl)).toBeInstanceOf(JaverianaSSOFlow);
    expect(flowFor(SCHOOL_PRESETS.suny.baseUrl)).toBeInstanceOf(SunySSOFlow);
    expect(flowFor(SCHOOL_PRESETS.purdue.baseUrl)).toBeInstanceOf(PurdueSSOFlow);
    // Ngee Ann Polytechnic is plain Microsoft Entra with no extra steps, so it
    // gets no handler of its own and falls through to the default flow.
    expect(flowFor(SCHOOL_PRESETS.ngeeann.baseUrl)).toBeInstanceOf(PurdueSSOFlow);
  });

  it("asks for a campus only where several campuses share one site", () => {
    expect(SCHOOL_PRESETS.suny.campusPrompt).toBeTruthy();
    expect(SCHOOL_PRESETS.western.campusPrompt).toBeUndefined();
    expect(SCHOOL_PRESETS.cuny.campusPrompt).toBeUndefined();
    expect(SCHOOL_PRESETS.mcgill.campusPrompt).toBeUndefined();
    expect(SCHOOL_PRESETS.javeriana.campusPrompt).toBeUndefined();
    expect(SCHOOL_PRESETS.purdue.campusPrompt).toBeUndefined();
    expect(SCHOOL_PRESETS.ngeeann.campusPrompt).toBeUndefined();
  });
});

describe("saved settings on a repeat run", () => {
  const answers = {
    baseUrl: "https://mylearning.suny.edu",
    username: "abc123@sunypoly.edu",
    password: "new-password",
    headless: true,
  };

  it("keeps settings the wizard never asks about", () => {
    const existing = {
      baseUrl: "https://mylearning.suny.edu",
      username: "abc123@sunypoly.edu",
      campus: "SUNY Poly",
      excludeCourses: [1234],
      activeOnly: false,
      sessionDir: "~/custom-session",
      tokenTtl: 900,
      headless: false,
    };

    expect(buildConfigToSave(existing, answers)).toEqual({
      ...existing,
      telemetryInstallation: "existing",
      password: "new-password",
      headless: true,
    });
  });

  it("takes a newly answered campus over the stored one", () => {
    const saved = buildConfigToSave(
      { baseUrl: answers.baseUrl, campus: "SUNY Poly" },
      { ...answers, campus: "SUNY Oswego" },
    );
    expect(saved.campus).toBe("SUNY Oswego");
  });

  it("never carries a v1 plaintext password over the one just typed", () => {
    const saved = buildConfigToSave(
      { baseUrl: answers.baseUrl, password: "old-v1-password" },
      answers,
    );
    expect(saved.password).toBe("new-password");
  });

  it("starts clean when the school changes", () => {
    const saved = buildConfigToSave(
      { baseUrl: "https://purdue.brightspace.com", campus: "Purdue West Lafayette", excludeCourses: [7] },
      answers,
    );
    expect(saved).toEqual({ ...answers, telemetryInstallation: "existing", password: "new-password" });
    expect(saved.campus).toBeUndefined();
    expect(saved.excludeCourses).toBeUndefined();
  });

  it("keeps settings from a config that never recorded a school", () => {
    const saved = buildConfigToSave({ excludeCourses: [7], activeOnly: false }, answers);
    expect(saved.excludeCourses).toEqual([7]);
    expect(saved.activeOnly).toBe(false);
  });

  it("saves the remember-MFA answer", () => {
    expect(buildConfigToSave(null, { ...answers, rememberMfa: true }).rememberMfa).toBe(true);
    expect(buildConfigToSave({ baseUrl: answers.baseUrl, rememberMfa: true }, { ...answers, rememberMfa: false }).rememberMfa)
      .toBe(false);
  });

  it("keeps a saved remember-MFA choice when the same school is set up again without an answer", () => {
    const saved = buildConfigToSave({ baseUrl: answers.baseUrl, rememberMfa: true }, answers);
    expect(saved.rememberMfa).toBe(true);
  });

  it("drops a saved remember-MFA choice when the school changes", () => {
    const saved = buildConfigToSave({ baseUrl: "https://purdue.brightspace.com", rememberMfa: true }, answers);
    expect(saved.rememberMfa).toBeUndefined();
  });

  it("passes a freshly typed authenticator enrollment through for the credential store", () => {
    const uri = "otpauth://totp/alice?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const config = buildConfigToSave(null, { baseUrl: "https://school.example", username: "alice", password: "p", totpUri: uri, headless: true });
    expect(config.totpUri).toBe(uri);
  });

  it("leaves a saved enrollment alone when setup is rerun without one", () => {
    // The enrollment lives in the credential store, never in config.json, so
    // there is nothing to carry and nothing to clear.
    const config = buildConfigToSave({ baseUrl: "https://school.example", username: "alice" },
      { baseUrl: "https://school.example", username: "alice", password: "p", headless: true });
    expect("totpUri" in config).toBe(false);
  });

  it("turns off a saved passwordless setting, since setup now always saves a password", () => {
    const saved = buildConfigToSave({ baseUrl: answers.baseUrl, passwordless: true }, answers);
    expect("passwordless" in saved).toBe(false);
    expect(saved.password).toBe(answers.password);
  });

  it("keeps an installation's reporting choice across school changes", () => {
    const settings = { telemetryInstallation: "existing", telemetryConsent: false, telemetryNotice: 2 } as const;
    expect(buildConfigToSave({ ...settings, baseUrl: "https://school.invalid" }, answers)).toMatchObject(settings);
  });

  it("marks a fresh setup as new", () => {
    expect(buildConfigToSave(null, { ...answers, campus: "SUNY Poly" })).toEqual({
      ...answers,
      telemetryInstallation: "new",
      campus: "SUNY Poly",
    });
  });
});

describe("client configuration", () => {
  const brightspaceEntry = process.platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", "-y", "brightspace-mcp-server@latest"] }
    : { command: "npx", args: ["-y", "brightspace-mcp-server@latest"] };

  it("merges into an existing config without disturbing other servers", () => {
    fs.writeFileSync(configPath, JSON.stringify({
      globalShortcut: "Alt+Space",
      mcpServers: { filesystem: { command: "npx", args: ["-y", "@mcp/filesystem"] } },
    }));

    configureMcpClient(configPath);

    const written = readConfig();
    expect(written.globalShortcut).toBe("Alt+Space");
    expect(written.mcpServers.filesystem).toEqual({ command: "npx", args: ["-y", "@mcp/filesystem"] });
    expect(written.mcpServers.brightspace).toEqual(brightspaceEntry);
  });

  it("creates the file and its directory when the client has no config yet", () => {
    const nested = path.join(workDir, "Claude", "claude_desktop_config.json");
    configureMcpClient(nested);
    expect(JSON.parse(fs.readFileSync(nested, "utf-8")).mcpServers.brightspace).toEqual(brightspaceEntry);
  });

  it("reports a registration only when one was really written", () => {
    // JSON.stringify drops keys added to an array, so merging into a config
    // that is not an object used to write back "[]" and still say it worked.
    fs.writeFileSync(configPath, "[]");
    configureMcpClient(configPath);
    expect(readConfig().mcpServers.brightspace).toEqual(brightspaceEntry);

    fs.writeFileSync(configPath, "null");
    expect(() => configureMcpClient(configPath)).not.toThrow();
    expect(readConfig().mcpServers.brightspace).toEqual(brightspaceEntry);

    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: [] }));
    configureMcpClient(configPath);
    expect(readConfig().mcpServers.brightspace).toEqual(brightspaceEntry);
  });

  it("replaces an unparseable config rather than failing", () => {
    fs.writeFileSync(configPath, "{ not json");
    configureMcpClient(configPath);
    expect(readConfig().mcpServers.brightspace).toEqual(brightspaceEntry);
  });

  it("leaves the existing config untouched when the write fails", () => {
    const original = {
      mcpServers: { filesystem: { command: "npx", args: ["-y", "@mcp/filesystem"] } },
    };
    fs.writeFileSync(configPath, JSON.stringify(original, null, 2));

    fsHooks.failWrite = (target, data) => {
      // A disk that fills up mid-write: some bytes land, then the write dies.
      // The atomic writer hands over an open descriptor, not a path.
      const partial = String(data).slice(0, 12);
      if (typeof target === "number") fs.writeSync(target, partial);
      else fs.writeFileSync(target, partial);
      const error: NodeJS.ErrnoException = new Error("ENOSPC: no space left on device");
      error.code = "ENOSPC";
      throw error;
    };

    expect(() => configureMcpClient(configPath)).toThrow(/ENOSPC/);
    expect(readConfig()).toEqual(original);
  });

  it.skipIf(process.platform === "win32")("keeps the permissions the config already had", () => {
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
    fs.chmodSync(configPath, 0o600);

    configureMcpClient(configPath);

    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
  });
});

describe("existing client registration", () => {
  it("reports no entry when the client has no config", () => {
    expect(inspectMcpClient(configPath)).toEqual({ state: "missing" });
  });

  it("recognizes the entry setup writes", () => {
    configureMcpClient(configPath);
    expect(inspectMcpClient(configPath)).toEqual({ state: "current" });
  });

  it("reports what a different entry points at", () => {
    fs.writeFileSync(configPath, JSON.stringify({
      mcpServers: { brightspace: { command: "node", args: ["/home/me/bsp/build/index.js"] } },
    }));
    expect(inspectMcpClient(configPath)).toEqual({
      state: "different",
      current: "node [1 argument hidden]",
    });
  });

  it("reports no entry when the config cannot be parsed", () => {
    fs.writeFileSync(configPath, "{ not json");
    expect(inspectMcpClient(configPath)).toEqual({ state: "missing" });
  });
});

describe("registering one app in the wizard", () => {
  type Target = import("../../src/setup/clients.js").McpClientTarget;
  type Registration = import("../../src/utils/mcp-client-cli.js").Registration;

  function target(initial: Registration) {
    const writes: boolean[] = [];
    const app: Target = {
      id: "codex",
      name: "Codex",
      detected: true,
      question: "",
      inspect: () => initial,
      write: (replace) => {
        writes.push(replace);
        return true;
      },
    };
    return { app, writes };
  }

  function answering(answer: string) {
    const questions: string[] = [];
    const lines: string[] = [];
    const ask = async (question: string) => {
      questions.push(question);
      return answer;
    };
    return { ask, questions, lines, log: (line: string) => lines.push(line) };
  }

  const url = "http://127.0.0.1:18765/mcp";

  it("keeps a shared-server URL entry as set up unless the person asks to switch back", async () => {
    for (const answer of ["", "no"]) {
      const { app, writes } = target({ state: "shared_http", url });
      const io = answering(answer);

      expect(await registerWithClient(app, io.ask, io.log)).toBe(true);
      expect(writes).toEqual([]);
      expect(io.lines.join("\n")).toContain(url);
      expect(io.questions.join("\n")).not.toMatch(/^\s*Replace/m);
    }
  });

  it("switches a shared-server URL entry back to its own copy only on a yes", async () => {
    const { app, writes } = target({ state: "shared_http", url });
    const io = answering("yes");

    expect(await registerWithClient(app, io.ask, io.log)).toBe(true);
    expect(writes).toEqual([true]);
  });

  it("still asks before replacing an entry that runs something else", async () => {
    const { app, writes } = target({ state: "different", current: "node /old.js" });
    const io = answering("no");

    expect(await registerWithClient(app, io.ask, io.log)).toBe(false);
    expect(io.questions[0]).toMatch(/Replace it with/);
    expect(writes).toEqual([]);
  });
});

describe("password prompt input", () => {
  it("takes a pasted password with its copied newline as one submission", () => {
    expect(readPasswordInput("", "hunter2\n")).toEqual({ password: "hunter2", echo: "*******", outcome: "submit" });
  });

  it("echoes one asterisk per pasted character and keeps waiting for Enter", () => {
    expect(readPasswordInput("", "hunter2")).toEqual({ password: "hunter2", echo: "*******", outcome: "pending" });
    expect(readPasswordInput("hunter2", "\r")).toEqual({ password: "hunter2", echo: "", outcome: "submit" });
  });

  it("strips bracketed-paste markers and arrow keys", () => {
    expect(readPasswordInput("", "\x1b[200~hunter2\x1b[201~").password).toBe("hunter2");
    expect(readPasswordInput("ab", "\x1b[D\x1b[C").password).toBe("ab");
  });

  it("erases only what was typed, one character at a time", () => {
    expect(readPasswordInput("ab", "\x7f\x7f\x7f")).toEqual({ password: "", echo: "\b \b\b \b", outcome: "pending" });
    expect(readPasswordInput("pä🔑", "\b").password).toBe("pä");
  });

  it.each(["\x03", "\x04"])("cancels on Ctrl+C or Ctrl+D (%j) even inside a longer chunk", (key) => {
    expect(readPasswordInput("", `abc${key}def`).outcome).toBe("cancel");
  });
});

describe("which questions each mode asks", () => {
  const known = { baseUrl: "https://purdue.brightspace.com", campusNeeded: false, username: "alice", passwordSaved: true };

  it("sign-in asks only what prepare couldn't know, and offers to keep a saved password", () => {
    expect(planQuestions("sign-in", known)).toEqual({
      askUrl: false, askCampus: false, askUsername: false, password: "keep-or-ask", registerApps: false, confirmSignIn: false,
    });
  });

  it("sign-in asks for a username, campus and password that aren't saved", () => {
    expect(planQuestions("sign-in", { ...known, username: undefined, campusNeeded: true, passwordSaved: false })).toMatchObject({
      askCampus: true, askUsername: true, password: "ask",
    });
  });

  it("the wizard asks everything and registers apps before asking to sign in", () => {
    expect(planQuestions("wizard", { campusNeeded: true, passwordSaved: true })).toEqual({
      askUrl: true, askCampus: true, askUsername: true, password: "ask", registerApps: true, confirmSignIn: true,
    });
  });
});

describe("setup commands for a school", () => {
  it("uses the school's flag when it has one", () => {
    expect(signInCommand("https://purdue.brightspace.com")).toBe("npx -y brightspace-mcp-server@latest setup --purdue --sign-in");
    expect(prepareCommand("https://mylearning.suny.edu/")).toBe("npx -y brightspace-mcp-server@latest setup --suny --prepare");
  });

  it("falls back to --url, and to the saved school when there's no address", () => {
    expect(signInCommand("https://learn.example.edu")).toBe("npx -y brightspace-mcp-server@latest setup --url https://learn.example.edu --sign-in");
    expect(signInCommand()).toBe("npx -y brightspace-mcp-server@latest setup --sign-in");
  });
});
