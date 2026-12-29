import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { D2LApiClient } from "../../src/api/client.js";
import { discoverVersions } from "../../src/api/version-discovery.js";
import { viaBrightspacePool, enableBrightspacePool, envProxyInUse, KEEP_ALIVE_MS } from "../../src/api/http-agent.js";
import type { TokenManager } from "../../src/auth/token-manager.js";
import { BASE_URL, reply, token, versions } from "./fixtures.js";

const execFileAsync = promisify(execFile);

/** A module instance with no shared state from the rest of this file. */
async function freshHttpAgent() {
  vi.resetModules();
  return import("../../src/api/http-agent.js");
}

describe("the Brightspace connection pool", () => {
  let originalFetch: typeof global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn(async (url: string) => reply(String(url).endsWith("/versions/") ? versions() : { ok: true }));
    global.fetch = fetchMock as unknown as typeof fetch;
    enableBrightspacePool();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  const dispatcherOf = (call: number) => (fetchMock.mock.calls[call][1] as { dispatcher?: unknown }).dispatcher;

  it("hands out one pool, so every request shares a warm connection", () => {
    expect(viaBrightspacePool()).toHaveProperty("dispatcher");
    expect((viaBrightspacePool() as { dispatcher: unknown }).dispatcher).toBe((viaBrightspacePool() as { dispatcher: unknown }).dispatcher);
  });

  it("keeps an idle connection longer than an AI app's pause between calls", () => {
    expect(KEEP_ALIVE_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("sends version discovery and API calls through the same pool", async () => {
    const tokenManager = { getToken: async () => token("jwt") } as unknown as TokenManager;
    const client = new D2LApiClient({ baseUrl: BASE_URL, tokenManager });

    await client.get(client.lp("/users/whoami"));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(dispatcherOf(0)).toBeDefined();
    expect(dispatcherOf(1)).toBe(dispatcherOf(0));
  });

  it("uses the pool for a bare version discovery too", async () => {
    await discoverVersions(BASE_URL);
    expect(dispatcherOf(0)).toBeDefined();
  });

  describe("against a real server", () => {
    // undici opens a second connection when the next request comes in the same tick
    // the first one finishes (the full package does too); after that they are reused.
    it("answers through the pool and reuses its connections", async () => {
      global.fetch = originalFetch;
      let connections = 0;
      const server = http.createServer((_request, response) => response.end("{}"));
      server.on("connection", () => { connections++; });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
        for (let i = 0; i < 4; i++) {
          const response = await fetch(url, { ...viaBrightspacePool() });
          expect(await response.text()).toBe("{}");
        }
        expect(connections).toBeLessThanOrEqual(2);
      } finally {
        await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      }
    });
  });

  // Loading undici's index costs about 80 ms of every runtime start (110 files:
  // its own fetch, WebSocket, cookies and cache). The pool needs only the agent.
  const built = fileURLToPath(new URL("../../build/api/http-agent.js", import.meta.url));
  it.skipIf(!existsSync(built))("loads the agent without the rest of undici", async () => {
    const script = `
      import { createRequire } from "node:module";
      const { enableBrightspacePool, viaBrightspacePool } = await import(${JSON.stringify(pathToFileURL(built).href)});
      enableBrightspacePool();
      viaBrightspacePool();
      // Windows paths use backslashes, so compare with forward slashes everywhere.
      const loaded = Object.keys(createRequire(import.meta.url).cache).map((file) => file.replaceAll("\\\\", "/")).filter((file) => file.includes("/undici/"));
      console.log(JSON.stringify({ count: loaded.length, fetch: loaded.some((file) => file.includes("/lib/web/fetch/")) }));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"], cwd: fileURLToPath(new URL("../..", import.meta.url)) });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    // Not "exit": the last output can arrive after it.
    await new Promise((resolve) => child.once("close", resolve));

    const { count, fetch } = JSON.parse(out.trim()) as { count: number; fetch: boolean };
    expect(fetch).toBe(false);
    expect(count).toBeGreaterThan(5);
    expect(count).toBeLessThan(40);
  }, 30_000);
});

describe("a command that exits when it is done", () => {
  it("sends nothing through the shared pool until a server turns it on", async () => {
    const fresh = await freshHttpAgent();

    expect(fresh.viaBrightspacePool()).toEqual({});
    fresh.enableBrightspacePool();
    expect(fresh.viaBrightspacePool()).toHaveProperty("dispatcher");
  });

  const built = fileURLToPath(new URL("../../build/api/http-agent.js", import.meta.url));

  // The idle connection of the shared pool is held for 2 minutes. A `sync`,
  // `doctor` or `setup` that finishes would stay alive that long after its work.
  it.skipIf(!existsSync(built))("exits within seconds of its last response, not after the pool's 2 minutes", async () => {
    const script = `
      import net from "node:net";
      import { Agent, setGlobalDispatcher } from "undici";
      const { viaBrightspacePool } = await import(${JSON.stringify(pathToFileURL(built).href)});
      // The accepted server socket keeps this child alive until the client
      // closes it. Shorten only the default dispatcher's 4-second wait: an
      // explicitly selected Brightspace pool still has its full idle timeout.
      setGlobalDispatcher(new Agent({ keepAliveTimeout: 80, keepAliveMaxTimeout: 80 }));
      const server = net.createServer((socket) => {
        socket.on("data", () => socket.write("HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\n{}"));
        socket.on("error", () => {});
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      server.unref();
      const response = await fetch("http://127.0.0.1:" + server.address().port + "/", { ...viaBrightspacePool() });
      console.log(await response.text());
    `;
    // Require a successful exit and the loopback response; a timed-out child
    // is killed rather than waiting for the real pool's 2-minute idle limit.
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], { timeout: 15_000, cwd: fileURLToPath(new URL("../..", import.meta.url)) });
    expect(stdout.trim()).toBe("{}");
  }, 30_000);
});

describe("envProxyInUse", () => {
  it("is on only when Node's env-proxy switch and a proxy variable are both set", () => {
    expect(envProxyInUse({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy:3128" }, [])).toBe(true);
    expect(envProxyInUse({ NODE_USE_ENV_PROXY: "1", http_proxy: "http://proxy:3128" }, [])).toBe(true);
    expect(envProxyInUse({ NODE_USE_ENV_PROXY: "1" }, [])).toBe(false);
    expect(envProxyInUse({ HTTPS_PROXY: "http://proxy:3128" }, [])).toBe(false);
    expect(envProxyInUse({}, [])).toBe(false);
  });

  it("also honours the --use-env-proxy flag", () => {
    expect(envProxyInUse({ HTTPS_PROXY: "http://proxy:3128" }, ["--use-env-proxy"])).toBe(true);
    expect(envProxyInUse({ HTTPS_PROXY: "http://proxy:3128", NODE_OPTIONS: "--use-env-proxy" }, [])).toBe(true);
  });
});

describe("the shared pool behind an environment proxy", () => {
  const saved = { ...process.env };
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const key of ["NODE_USE_ENV_PROXY", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  const listen = (handler: http.RequestListener) =>
    new Promise<http.Server>((resolve) => {
      const server = http.createServer(handler);
      servers.push(server);
      server.listen(0, "127.0.0.1", () => resolve(server));
    });

  it("still sends a request through the proxy when Node is set to use one", async () => {
    let proxied = 0;
    const target = await listen((_request, response) => response.end("via-proxy"));
    // A real proxy tunnels with CONNECT. This one ignores the unresolvable name
    // and connects to the target, as a proxy that can resolve it would.
    const proxy = await listen((_request, response) => response.end("not a tunnel"));
    proxy.on("connect", (_request, client, head) => {
      proxied++;
      const upstream = net.connect((target.address() as AddressInfo).port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    process.env.NODE_USE_ENV_PROXY = "1";
    process.env.HTTP_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    const fresh = await freshHttpAgent();
    fresh.enableBrightspacePool();

    // The host does not resolve: only the proxy can answer.
    const response = await fetch(`http://school.invalid:${(target.address() as AddressInfo).port}/`, { ...fresh.viaBrightspacePool() });

    expect(await response.text()).toBe("via-proxy");
    expect(proxied).toBe(1);
  });

  it("goes direct when no proxy is configured", async () => {
    const target = await listen((_request, response) => response.end("direct"));
    delete process.env.NODE_USE_ENV_PROXY;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    const fresh = await freshHttpAgent();
    fresh.enableBrightspacePool();

    const response = await fetch(`http://127.0.0.1:${(target.address() as AddressInfo).port}/`, { ...fresh.viaBrightspacePool() });

    expect(await response.text()).toBe("direct");
  });
});
