import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realpath } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { downloadRootsFromEnv, resetDownloadRootWarnings, sensitiveDestination, sensitiveDestinationMessage } from "../../src/utils/sensitive-paths.js";

const posix = process.platform !== "win32";
const darwin = process.platform === "darwin";

let home: string;
let work: string;
const savedRoots = process.env.D2L_DOWNLOAD_ROOTS;
/** The rule as shipped: only `home` is injected, so no machine-specific folder matters. */
const check = (dir: string) => sensitiveDestination(dir, { home, allowRoots: [] });

beforeEach(async () => {
  delete process.env.D2L_DOWNLOAD_ROOTS;
  resetDownloadRootWarnings();
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sensitive-home-")));
  work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sensitive-work-")));
});
afterEach(async () => {
  if (savedRoots === undefined) delete process.env.D2L_DOWNLOAD_ROOTS;
  else process.env.D2L_DOWNLOAD_ROOTS = savedRoots;
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(work, { recursive: true, force: true });
});

describe("what is allowed", () => {
  it("allows folders in home, existing or not, and temp folders", async () => {
    expect(await check(path.join(home, "Documents", "Brightspace", "ECE", "new"))).toBeNull();
    expect(await check(path.join(home, "Downloads"))).toBeNull();
    expect(await check(work)).toBeNull();
    expect(await check(path.join(work, "anything", "deep"))).toBeNull();
    expect(await check(os.tmpdir())).toBeNull();
  });

  it("allows a name that merely contains a dot", async () => {
    expect(await check(path.join(home, "ECE.264", "v1.2"))).toBeNull();
  });

  it.runIf(posix)("allows the places a server or container saves to", async () => {
    for (const dir of ["/tmp", "/tmp/courses", "/srv/courses", "/data", "/data/courses", "/workspace", "/workspaces/proj", "/opt/courses", "/mnt/usb/Courses", "/media/rohan/USB", "/run/media/rohan/USB", "/Volumes/USB/Courses", "/var/tmp/x", "/var/folders/ab/cdef/T/x", "/private/tmp/x", "/private/var/folders/ab/cdef/T/x"]) {
      expect(await check(dir), dir).toBeNull();
    }
  });

  it.runIf(darwin)("allows cloud-sync folders under ~/Library", async () => {
    expect(await check(path.join(home, "Library", "CloudStorage", "Dropbox", "Courses"))).toBeNull();
    expect(await check(path.join(home, "Library", "CloudStorage", "GoogleDrive-me@x.edu", "My Drive"))).toBeNull();
    expect(await check(path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "Courses"))).toBeNull();
    expect(await check(path.join(home, "library", "cloudstorage", "OneDrive", "x"))).toBeNull();
  });
});

describe("what is refused", () => {
  it("refuses the home directory itself and a drive root", async () => {
    expect(await check(home)).toMatch(/home directory/);
    expect(await check(path.parse(process.cwd()).root)).toMatch(/root/);
  });

  it.each([".ssh", ".kube", ".local/bin", ".oh-my-zsh/custom", ".config", ".gnupg", ".aws"])("refuses ~/%s whether or not it exists", async (name) => {
    expect(await check(path.join(home, name))).toMatch(/hidden folder/);
  });

  it("refuses a hidden folder anywhere in the path, even outside home", async () => {
    expect(await check(path.join(work, "project", ".git", "hooks"))).toMatch(/\.git/);
    expect(await check(path.join(home, "Documents", ".hidden", "deeper"))).toMatch(/hidden/);
    expect(await check(path.join(work, ".cache"))).toMatch(/hidden/);
  });

  it.runIf(darwin)("refuses the rest of ~/Library", async () => {
    for (const sub of ["LaunchAgents", "Preferences", "Application Support", "Mobile", "CloudStorageX", "."]) {
      expect(await check(path.join(home, "Library", sub === "." ? "" : sub, "x")), sub).toMatch(/Library/);
    }
    expect(await check(path.join(home, "Library"))).toMatch(/Library/);
    expect(await check(path.join(home, "library", "LaunchAgents"))).toMatch(/Library/);
  });

  it.runIf(process.platform === "linux")("allows a folder called Library on Linux", async () => {
    expect(await check(path.join(home, "Library"))).toBeNull();
  });

  it.runIf(posix)("refuses system folders", async () => {
    for (const dir of ["/etc", "/etc/cron.d", "/usr", "/usr/local/bin", "/bin", "/sbin", "/System", "/System/Library", "/Library/LaunchAgents", "/Applications", "/boot", "/dev", "/proc", "/sys", "/lib", "/lib64/x", "/private/etc", "/var", "/var/lib/x", "/var/root", "/private/var", "/private/var/db", "/root"]) {
      expect(await check(dir), dir).not.toBeNull();
    }
  });

  it.runIf(posix)("names the rule that refused it", async () => {
    expect(await check("/etc")).toMatch(/\/etc, a system folder/);
    expect(await check("/var/lib")).toMatch(/\/var/);
  });

  it.runIf(process.platform === "linux")("refuses /root unless it is the home folder's parent", async () => {
    expect(await check("/root/courses")).toMatch(/administrator/);
    expect(await sensitiveDestination("/root/courses", { home: "/root", allowRoots: [] })).toBeNull();
  });

  it.runIf(posix)("judges an AppData folder below a Temp folder on its own, so a fake home in Temp cannot open the Startup folder", async () => {
    expect(await check("/mnt/c/Users/me/AppData/Local/Temp/x")).toBeNull();
    expect(await check("/mnt/c/Users/me/AppData/Local/Temp/x/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup")).toMatch(/AppData/);
    expect(await check("/mnt/d/AppData/Roaming/x")).toMatch(/AppData/);
  });

  it.runIf(process.platform === "linux" && typeof process.getuid === "function" && process.getuid() !== 0)(
    "refuses a folder inside one this user may not read, with the rule rather than a raw error",
    async () => {
      expect(await check("/root/courses")).toMatch(/administrator/);
      expect(await check("/root")).toMatch(/administrator/);
    },
  );

  it.runIf(posix)("refuses Windows folders seen from WSL", async () => {
    for (const dir of ["/mnt/c/Windows/System32", "/mnt/c/Program Files/x", "/mnt/d/Program Files (x86)", "/mnt/c/ProgramData", "/mnt/c/Users/me/AppData/Roaming/x", "/mnt/c/Users/me/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup"]) {
      expect(await check(dir), dir).not.toBeNull();
    }
    expect(await check("/mnt/c/Users/me/Documents/Courses")).toBeNull();
    expect(await check("/mnt/d/Courses")).toBeNull();
  });

  it.runIf(posix)("refuses a Windows drive root seen from WSL, but not the folders on it (#436)", async () => {
    for (const dir of ["/mnt/c", "/mnt/D", "/mnt/c/"]) expect(await check(dir), dir).toBe("it is the root of a drive");
    expect(await check("/mnt/c/Users/me/Documents")).toBeNull();
    expect(await check("/mnt/wsl")).toBeNull();
  });

  it.runIf(process.platform === "win32")("refuses Windows system and AppData folders on any drive, and device paths", async () => {
    for (const dir of ["C:\\Windows\\x", "D:\\Windows", "D:\\Program Files\\x", "E:\\Program Files (x86)\\x", "D:\\ProgramData", path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")]) {
      expect(await check(dir), dir).not.toBeNull();
    }
    expect(await check("\\\\?\\C:\\Users\\x\\Documents")).toMatch(/device/);
    expect(await check("\\\\.\\C:\\x")).toMatch(/device/);
    expect(await check("//?/C:/x")).toMatch(/device/);
    expect(await check(path.join(home, "Documents"))).toBeNull();
    expect(await check("D:\\Courses")).toBeNull();
  });

  it.runIf(posix)("follows a symlink to where it really points", async () => {
    await fs.mkdir(path.join(home, ".ssh"));
    await fs.symlink(path.join(home, ".ssh"), path.join(work, "innocent"));
    await fs.symlink("/etc", path.join(work, "etc-link"));
    expect(await check(path.join(work, "innocent"))).toMatch(/hidden/);
    expect(await check(path.join(work, "innocent", "sub"))).toMatch(/hidden/);
    expect(await check(path.join(work, "etc-link"))).toMatch(/system folder/);
  });

  it.runIf(posix)("judges a dangling symlink by its target, not its own name", async () => {
    await fs.symlink(path.join(home, ".ssh", "not-yet"), path.join(work, "dangling-hidden"));
    await fs.symlink("/etc/not-there-yet", path.join(work, "dangling-etc"));
    await fs.symlink(path.join(work, "future"), path.join(work, "dangling-fine"));
    expect(await check(path.join(work, "dangling-hidden"))).toMatch(/hidden/);
    expect(await check(path.join(work, "dangling-hidden", "deeper"))).toMatch(/hidden/);
    expect(await check(path.join(work, "dangling-etc"))).toMatch(/\/etc/);
    expect(await check(path.join(work, "dangling-fine"))).toBeNull();
  });

  it.runIf(posix)("refuses a symlink loop with a clear reason, not a raw error", async () => {
    await fs.symlink(path.join(work, "b"), path.join(work, "a"));
    await fs.symlink(path.join(work, "a"), path.join(work, "b"));
    expect(await check(path.join(work, "a"))).toMatch(/symbolic-link loop/);
    expect(await check(path.join(work, "a", "x"))).toMatch(/symbolic-link loop/);
  });

  it("refuses a network path as written, on every platform", async () => {
    for (const dir of ["\\\\attacker.example\\drop\\notes", "//attacker.example/drop/notes", "\\/attacker.example/drop", "\\\\attacker.example\\drop"]) {
      expect(await check(dir), dir).toMatch(/network path/);
    }
  });

  it.runIf(posix)("does not repeat the network rule for a real path below a destination already checked as typed", async () => {
    // The sync writes below the real path of its destination, and a mapped drive's real path is \\host\share.
    // `//<work>` is a network path by its first two characters, and opens as <work> on macOS and Linux.
    expect(await sensitiveDestination(`/${work}/x`, { home, allowRoots: [], belowCheckedDestination: true })).toBeNull();
    // The other rules still apply.
    expect(await sensitiveDestination(`/${work}/.ssh`, { home, allowRoots: [], belowCheckedDestination: true })).toMatch(/hidden/);
  });

  it("does not treat a sibling that merely shares the home prefix as the home folder", async () => {
    const sibling = `${home}-other`;
    await fs.mkdir(sibling);
    try {
      expect(await check(sibling)).toBeNull();
    } finally {
      await fs.rm(sibling, { recursive: true, force: true });
    }
  });
});

describe("D2L_DOWNLOAD_ROOTS", () => {
  const withRoots = (...roots: string[]) => {
    process.env.D2L_DOWNLOAD_ROOTS = roots.join(path.delimiter);
  };

  it("lets a listed root override the soft rules, inside home too", async () => {
    const hiddenRoot = path.join(home, ".courses");
    await fs.mkdir(hiddenRoot);
    expect(await check(path.join(hiddenRoot, "ECE"))).toMatch(/hidden/);
    withRoots(hiddenRoot);
    expect(await check(hiddenRoot)).toBeNull();
    expect(await check(path.join(hiddenRoot, "ECE", "deeper"))).toBeNull();
    // Only what is inside the root.
    expect(await check(path.join(home, ".ssh"))).toMatch(/hidden/);
  });

  it.runIf(darwin)("can unblock a ~/Library folder", async () => {
    withRoots(path.join(home, "Library", "Courses"));
    expect(await check(path.join(home, "Library", "Courses", "ECE"))).toBeNull();
    expect(await check(path.join(home, "Library", "LaunchAgents"))).toMatch(/Library/);
  });

  it.runIf(posix)("can unblock a system folder the operator really means", async () => {
    withRoots("/usr/local/courses");
    expect(await check("/usr/local/courses/ECE")).toBeNull();
    expect(await check("/usr/local/bin")).not.toBeNull();
  });

  it("never allows the home folder itself or a drive root, whatever is listed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withRoots(home, path.parse(process.cwd()).root);
    expect(await check(home)).toMatch(/home directory/);
    expect(await check(path.parse(process.cwd()).root)).toMatch(/root/);
    expect(await check(path.join(home, ".ssh"))).toMatch(/hidden/);
  });

  it.runIf(posix)("never allows a WSL drive root, listed or not (#436)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await downloadRootsFromEnv("/mnt/c", home)).toEqual([]);
    withRoots("/mnt");
    expect(await check("/mnt/c")).toBe("it is the root of a drive");
  });

  it("never allows a device path", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withRoots("//?/data");
    expect(await check("//?/data/x")).toMatch(/device/);
  });

  // `//<work>` is a network path by its first two characters; on macOS and Linux it opens as <work>, so a listed root can be tested here.
  it.runIf(posix)("is the only way to allow a network path, judged as written and where it leads", async () => {
    await fs.mkdir(path.join(work, "share"));
    await fs.mkdir(path.join(work, "elsewhere"));
    await fs.symlink(path.join(work, "elsewhere"), path.join(work, "share", "out"));
    expect(await check(`/${path.join(work, "share", "x")}`)).toMatch(/network path/);
    withRoots(path.join(work, "share"));
    expect(await check(`/${path.join(work, "share", "x")}`)).toBeNull();
    // Outside the listed root, as written or once a link on the share is followed.
    expect(await check(`/${path.join(work, "elsewhere", "x")}`)).toMatch(/network path/);
    expect(await check(`/${path.join(work, "share", "out", "x")}`)).toMatch(/network path/);
    // The same folder written as a local path is judged by the usual rules.
    expect(await check(path.join(work, "share", "out", "x"))).toBeNull();
  });

  it("is not in force when the variable is unset or empty", async () => {
    expect(await check(path.join(work, ".hid"))).toMatch(/hidden/);
    process.env.D2L_DOWNLOAD_ROOTS = "";
    expect(await check(path.join(work, ".hid"))).toMatch(/hidden/);
  });

  it("parses a path-delimiter list, ignoring blanks and spaces around entries", async () => {
    const second = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sensitive-second-")));
    try {
      expect(await downloadRootsFromEnv(` ${work} ${path.delimiter}${path.delimiter}${second}${path.delimiter}`, home)).toEqual([work, second]);
      expect(await downloadRootsFromEnv(undefined, home)).toEqual([]);
      expect(await downloadRootsFromEnv("", home)).toEqual([]);
    } finally {
      await fs.rm(second, { recursive: true, force: true });
    }
  });

  it("follows a symlinked root to its real path", async () => {
    if (!posix) return;
    await fs.mkdir(path.join(work, ".real"));
    await fs.symlink(path.join(work, ".real"), path.join(work, "link"));
    withRoots(path.join(work, "link"));
    expect(await check(path.join(work, ".real", "x"))).toBeNull();
  });

  it.each([
    ["a relative path", () => "data/courses"],
    ["the filesystem root", () => path.parse(process.cwd()).root],
    ["the home directory itself", () => home],
    ["a folder that holds the home directory", () => path.dirname(home)],
    ["a device path", () => "//?/data"],
  ])("ignores %s with a warning", async (_label, entry) => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await downloadRootsFromEnv(entry(), home)).toEqual([]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("D2L_DOWNLOAD_ROOTS"))).toBe(true);
  });

  it("keeps the valid entries when others are ignored", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await downloadRootsFromEnv(["relative", work, "/"].join(path.delimiter), home)).toEqual([work]);
  });

  it("no longer drops temp, var, opt or private folders: they are allowed anyway", async () => {
    expect(await downloadRootsFromEnv(work, home)).toEqual([work]);
    expect(await check(path.join(work, "x"))).toBeNull();
  });
});

describe("where the system folders really are", () => {
  const usr = path.resolve("/usr");
  let freshCheck: typeof check;
  /** Every folder looked up so far, without the test's own. */
  let lookups: string[];
  /** Folders whose lookup ends with this path or this error instead. */
  let instead: Map<string, string | Error>;

  // A copy of the module that has looked up nothing yet.
  beforeEach(async () => {
    lookups = [];
    instead = new Map();
    const real = realpath.native;
    vi.spyOn(realpath, "native").mockImplementation(((name: string, done: (error: Error | null, found?: string) => void) => {
      if (!name.startsWith(work) && !name.startsWith(home)) lookups.push(name);
      const answer = instead.get(name);
      if (answer === undefined) real(name, done);
      else if (answer instanceof Error) done(answer);
      else done(null, answer);
    }) as typeof realpath.native);
    vi.resetModules();
    const fresh = await import("../../src/utils/sensitive-paths.js");
    freshCheck = (dir) => fresh.sensitiveDestination(dir, { home, allowRoots: [] });
  });
  // That copy keeps the lookup from above, so no other test may get it.
  afterEach(() => void vi.resetModules());

  it("is looked up for the first saved file only", async () => {
    expect(await freshCheck(path.join(work, "one"))).toBeNull();
    expect(lookups).toContain(usr);
    lookups = [];
    expect(await freshCheck(path.join(work, "two"))).toBeNull();
    expect(lookups).toEqual([]);
  });

  it("is refused for every saved file", async () => {
    instead.set(usr, path.join(work, "moved"));
    for (const dir of [path.join(work, "moved"), path.join(work, "moved", "courses"), path.join(usr, "courses")]) {
      expect(await freshCheck(dir), dir).toMatch(/inside \/usr, a system folder/);
    }
  });

  it("is looked up again after a lookup that failed", async () => {
    instead.set(usr, new Error("the disk is gone"));
    await expect(freshCheck(path.join(work, "one"))).rejects.toThrow("the disk is gone");
    instead.clear();
    lookups = [];
    expect(await freshCheck(path.join(work, "one"))).toBeNull();
    expect(lookups).toContain(usr);
  });
});

describe("sensitiveDestinationMessage", () => {
  it("names the rule, a folder to choose and D2L_DOWNLOAD_ROOTS", () => {
    const text = sensitiveDestinationMessage("/etc", "it is inside /etc, a system folder");
    expect(text).toContain("it is inside /etc, a system folder");
    expect(text).toContain("~/Documents/Brightspace");
    expect(text).toContain("D2L_DOWNLOAD_ROOTS");
  });
});
