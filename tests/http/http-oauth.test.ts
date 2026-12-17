import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../../src/server.js";
import { MCP_PATH, startHttpServer, type RunningHttpServer } from "../../src/http-server.js";
import {
  ACCESS_TOKEN_TTL_MS, HttpOAuth, MAX_APPROVAL_FAILURES, MAX_REGISTRATIONS_PER_HOUR, OAUTH_PATHS, resolvePublicUrl,
} from "../../src/http-oauth.js";
import { baseConfig, stubSchool } from "./school.js";

/**
 * The OAuth sign-in a cloud connector goes through: discovery, dynamic
 * registration, the owner's approval, PKCE code exchange, refresh rotation,
 * and the MCP endpoint accepting the token. Real sockets, no browser.
 */

const TOKEN = "t".repeat(48);
const PUBLIC = "https://mcp.example.com";
const HOST = "mcp.example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

describe("OAuth for cloud connectors", { timeout: 30_000 }, () => {
  let dir: string;
  let running: RunningHttpServer | undefined;
  let now = Date.parse("2026-12-16T12:00:00Z");

  beforeEach(() => {
    stubSchool();
    dir = mkdtempSync(join(tmpdir(), "bs-oauth-"));
    now = Date.parse("2026-12-16T12:00:00Z");
  });

  afterEach(async () => {
    await running?.close();
    running = undefined;
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  const storePath = () => join(dir, "http-oauth.json");
  const makeOAuth = () => new HttpOAuth({ publicUrl: PUBLIC, ownerSecret: TOKEN, storePath: storePath(), mcpPath: MCP_PATH, now: () => now });

  async function listen(oauth = makeOAuth()): Promise<RunningHttpServer> {
    running = await startHttpServer({ runtime: createRuntime(baseConfig(), "test"), token: TOKEN, port: 0, allowedHosts: [HOST], oauth });
    return running;
  }

  function call(port: number, method: string, path: string, options: { headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { Host: HOST, ...options.headers } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end(options.body);
    });
  }

  const form = (fields: Record<string, string>) => ({
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const json = (value: unknown) => ({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });

  function pkce() {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  }

  async function register(port: number, extra: Record<string, unknown> = {}) {
    const reply = await call(port, "POST", OAUTH_PATHS.register, json({
      client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], ...extra,
    }));
    expect(reply.status).toBe(201);
    return JSON.parse(reply.body) as { client_id: string; client_secret?: string };
  }

  function authorizeFields(clientId: string, challenge: string, extra: Record<string, string> = {}) {
    return {
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
      code_challenge_method: "S256", state: "xyz", resource: `${PUBLIC}/mcp`, ...extra,
    };
  }

  async function approve(port: number, clientId: string, challenge: string, ownerToken = TOKEN): Promise<Reply> {
    return call(port, "POST", OAUTH_PATHS.authorize, {
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: PUBLIC },
      body: new URLSearchParams({ ...authorizeFields(clientId, challenge), owner_token: ownerToken, decision: "approve" }).toString(),
    });
  }

  async function signIn(port: number) {
    const client = await register(port);
    const { verifier, challenge } = pkce();
    const approved = await approve(port, client.client_id, challenge);
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.location as string);
    const tokens = await call(port, "POST", OAUTH_PATHS.token, form({
      grant_type: "authorization_code", code: location.searchParams.get("code") ?? "", redirect_uri: REDIRECT,
      client_id: client.client_id, code_verifier: verifier, resource: `${PUBLIC}/mcp`,
    }));
    expect(tokens.status).toBe(200);
    return { client, tokens: JSON.parse(tokens.body) as { access_token: string; refresh_token: string; expires_in: number } };
  }

  const listTools = (port: number, token: string) => call(port, "POST", MCP_PATH, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } }),
  });

  it("points an app without a token at the sign-in, and publishes the metadata it needs", async () => {
    const { port } = await listen();
    const denied = await listTools(port, "nope");
    expect(denied.status).toBe(401);
    expect(denied.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`);

    const resource = JSON.parse((await call(port, "GET", "/.well-known/oauth-protected-resource/mcp")).body);
    expect(resource).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    const server = JSON.parse((await call(port, "GET", OAUTH_PATHS.authorizationServer)).body);
    expect(server).toMatchObject({
      issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/oauth/authorize`, token_endpoint: `${PUBLIC}/oauth/token`,
      registration_endpoint: `${PUBLIC}/oauth/register`, code_challenge_methods_supported: ["S256"],
    });
  });

  it("signs an app in, serves MCP with its token, rotates refresh tokens and keeps them across a restart", async () => {
    const { port } = await listen();
    const { client, tokens } = await signIn(port);
    expect(tokens.expires_in).toBe(ACCESS_TOKEN_TTL_MS / 1000);
    expect((await listTools(port, tokens.access_token)).status).toBe(200);
    // The server token still works beside OAuth.
    expect((await listTools(port, TOKEN)).status).toBe(200);

    const refreshed = await call(port, "POST", OAUTH_PATHS.token, form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }));
    expect(refreshed.status).toBe(200);
    const next = JSON.parse(refreshed.body);
    // The old refresh token is used up.
    const reused = await call(port, "POST", OAUTH_PATHS.token, form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }));
    expect(JSON.parse(reused.body).error).toBe("invalid_grant");

    // Only hashes are on disk, readable by the owner only.
    const stored = readFileSync(storePath(), "utf8");
    expect(stored).not.toContain(next.access_token);
    expect(stored).not.toContain(next.refresh_token);
    if (process.platform !== "win32") expect(statSync(storePath()).mode & 0o777).toBe(0o600);

    await running?.close();
    const { port: again } = await listen();
    expect((await listTools(again, next.access_token)).status).toBe(200);
    now += ACCESS_TOKEN_TTL_MS + 1;
    expect((await listTools(again, next.access_token)).status).toBe(401);
  });

  it("shows the app and where it returns to, and refuses a wrong server token", async () => {
    const { port } = await listen();
    const client = await register(port, { client_name: "<script>x</script>" });
    const { challenge } = pkce();
    const page = await call(port, "GET", `${OAUTH_PATHS.authorize}?${new URLSearchParams(authorizeFields(client.client_id, challenge))}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("claude.ai");
    expect(page.body).toContain("&lt;script&gt;");
    expect(page.body).not.toContain("<script>");
    expect(page.headers["x-frame-options"]).toBe("DENY");

    const wrong = await approve(port, client.client_id, challenge, "w".repeat(48));
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain("not this server");
    expect(wrong.headers.location).toBeUndefined();
  });

  it("pauses approvals after repeated wrong tokens", async () => {
    const { port } = await listen();
    const client = await register(port);
    const { challenge } = pkce();
    for (let i = 0; i < MAX_APPROVAL_FAILURES; i++) expect((await approve(port, client.client_id, challenge, `bad${i}`)).status).toBe(401);
    expect((await approve(port, client.client_id, challenge)).status).toBe(429);
    now += 16 * 60 * 1000;
    expect((await approve(port, client.client_id, challenge)).status).toBe(302);
  });

  it("refuses a wrong PKCE verifier, a reused code, an unregistered return address and a foreign resource", async () => {
    const { port } = await listen();
    const client = await register(port);
    const { verifier, challenge } = pkce();
    const code = new URL((await approve(port, client.client_id, challenge)).headers.location as string).searchParams.get("code") ?? "";
    const bad = await call(port, "POST", OAUTH_PATHS.token, form({ grant_type: "authorization_code", code, client_id: client.client_id, code_verifier: pkce().verifier }));
    expect(JSON.parse(bad.body).error).toBe("invalid_grant");
    // A failed exchange still uses the code up.
    const reuse = await call(port, "POST", OAUTH_PATHS.token, form({ grant_type: "authorization_code", code, client_id: client.client_id, code_verifier: verifier }));
    expect(JSON.parse(reuse.body).error).toBe("invalid_grant");

    const elsewhere = await call(port, "GET", `${OAUTH_PATHS.authorize}?${new URLSearchParams(authorizeFields(client.client_id, challenge, { redirect_uri: "https://evil.example/cb" }))}`);
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.headers.location).toBeUndefined();

    const foreign = await call(port, "GET", `${OAUTH_PATHS.authorize}?${new URLSearchParams(authorizeFields(client.client_id, challenge, { resource: "https://other.example/mcp" }))}`);
    expect(new URL(foreign.headers.location as string).searchParams.get("error")).toBe("invalid_target");

    const noPkce = await call(port, "GET", `${OAUTH_PATHS.authorize}?${new URLSearchParams(authorizeFields(client.client_id, challenge, { code_challenge_method: "plain" }))}`);
    expect(new URL(noPkce.headers.location as string).searchParams.get("error")).toBe("invalid_request");
  });

  it("checks a confidential app's secret, and lets an app revoke its token", async () => {
    const { port } = await listen();
    const client = await register(port, { token_endpoint_auth_method: "client_secret_post" });
    expect(client.client_secret).toMatch(/^bss_/);
    const { verifier, challenge } = pkce();
    const code = new URL((await approve(port, client.client_id, challenge)).headers.location as string).searchParams.get("code") ?? "";
    const noSecret = await call(port, "POST", OAUTH_PATHS.token, form({ grant_type: "authorization_code", code, client_id: client.client_id, code_verifier: verifier }));
    expect(noSecret.status).toBe(401);

    const { challenge: c2, verifier: v2 } = pkce();
    const code2 = new URL((await approve(port, client.client_id, c2)).headers.location as string).searchParams.get("code") ?? "";
    const basic = Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64");
    const ok = await call(port, "POST", OAUTH_PATHS.token, {
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: code2, code_verifier: v2 }).toString(),
    });
    expect(ok.status).toBe(200);
    const { access_token } = JSON.parse(ok.body);
    expect((await call(port, "POST", OAUTH_PATHS.revoke, form({ token: access_token, client_id: client.client_id, client_secret: client.client_secret ?? "" }))).status).toBe(200);
    expect((await listTools(port, access_token)).status).toBe(401);
  });

  it("refuses dangerous return addresses and limits registrations", async () => {
    const { port } = await listen();
    for (const uri of ["javascript:alert(1)", "http://evil.example/cb", "data:text/html,x", "https://ok.example/cb#frag"]) {
      const reply = await call(port, "POST", OAUTH_PATHS.register, json({ redirect_uris: [uri], token_endpoint_auth_method: "none" }));
      expect(reply.status, uri).toBe(400);
    }
    expect((await call(port, "POST", OAUTH_PATHS.register, json({ redirect_uris: ["http://127.0.0.1:3000/cb"], token_endpoint_auth_method: "none" }))).status).toBe(201);
    for (let i = 1; i < MAX_REGISTRATIONS_PER_HOUR; i++) await register(port);
    expect((await call(port, "POST", OAUTH_PATHS.register, json({ redirect_uris: [REDIRECT] }))).status).toBe(429);
  });

  it("keeps OAuth off unless D2L_HTTP_PUBLIC_URL is set, and accepts only an https origin", () => {
    expect(resolvePublicUrl({})).toBeUndefined();
    expect(resolvePublicUrl({ D2L_HTTP_PUBLIC_URL: " https://MCP.example.com/ " })).toBe("https://mcp.example.com");
    expect(resolvePublicUrl({ D2L_HTTP_PUBLIC_URL: "http://127.0.0.1:18765" })).toBe("http://127.0.0.1:18765");
    expect(() => resolvePublicUrl({ D2L_HTTP_PUBLIC_URL: "http://mcp.example.com" })).toThrow(/https/);
    expect(() => resolvePublicUrl({ D2L_HTTP_PUBLIC_URL: "https://mcp.example.com/mcp" })).toThrow(/no path/);
    expect(() => resolvePublicUrl({ D2L_HTTP_PUBLIC_URL: "not a url" })).toThrow(/Invalid D2L_HTTP_PUBLIC_URL/);
  });

  it("serves no OAuth endpoints when it is off", async () => {
    running = await startHttpServer({ runtime: createRuntime(baseConfig(), "test"), token: TOKEN, port: 0, allowedHosts: [HOST] });
    expect((await call(running.port, "GET", OAUTH_PATHS.authorizationServer)).status).toBe(404);
    expect((await listTools(running.port, "nope")).headers["www-authenticate"]).toBe("Bearer");
  });
});
