/**
 * Brightspace MCP Server
 * Copyright (c) 2026 Rohan Muppa. All rights reserved.
 * Licensed under MIT — see LICENSE file for details.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { log } from "./utils/logger.js";

/**
 * OAuth 2.1 for the `http` command, so cloud connectors can reach it.
 *
 * Cloud connectors (Claude's custom connectors on web and phone, ChatGPT's
 * custom MCP servers, agents that run on a provider's servers) cannot send a
 * fixed `Authorization` header: they sign in with OAuth, registering
 * themselves with dynamic client registration (RFC 7591) and using PKCE.
 * This module is that authorization server, built into the MCP server.
 *
 * The person who runs the server approves each app once, on a page that asks
 * for the server's own token (D2L_HTTP_TOKEN). There are no accounts: whoever
 * holds that token owns the server. Access tokens last an hour; refresh tokens
 * 90 days and are replaced on every use. Only SHA-256 hashes of tokens are
 * kept, in a file next to config.json, so a restart keeps every app connected.
 *
 * **Why:** cloud connectors accept only OAuth or no authentication (checked
 * 2026-12-16 against Claude's connector settings and OpenAI's custom MCP server
 * docs), and the first public deployment needed to reach phone apps.
 */

export const OAUTH_PATHS = {
  protectedResource: "/.well-known/oauth-protected-resource",
  authorizationServer: "/.well-known/oauth-authorization-server",
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  revoke: "/oauth/revoke",
} as const;

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
/** An app that registered but was never approved is forgotten after a day. */
const UNAPPROVED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CLIENTS = 100;
const MAX_FORM_BYTES = 16 * 1024;
/**
 * Wrong tokens typed on the approval page, across everyone. The token is 128
 * bits or more, so this is not what stops guessing; it keeps a scanner from
 * filling the log and the CPU. Approved apps keep working while it is locked.
 */
export const MAX_APPROVAL_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const MAX_REGISTRATIONS_PER_HOUR = 30;

const BLOCKED_REDIRECT_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "filesystem:"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

/**
 * D2L_HTTP_PUBLIC_URL: the https:// address apps use to reach this server
 * through a reverse proxy, such as `https://mcp.example.com`. Setting it turns
 * OAuth on. Only the origin: OAuth metadata names this exact address, so a
 * path or a typo here would break every app's sign-in.
 */
export function resolvePublicUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.D2L_HTTP_PUBLIC_URL?.trim();
  if (!raw) return undefined;
  const fail = (why: string): never => {
    throw new Error(`Invalid D2L_HTTP_PUBLIC_URL ${JSON.stringify(raw)}: ${why}`);
  };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("expected an address such as https://mcp.example.com.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    fail("it must start with https://. Apps send their sign-in over it.");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    fail("give only the address, such as https://mcp.example.com, with no path.");
  }
  return url.origin;
}

interface ClientRecord {
  name?: string;
  redirectUris: string[];
  authMethod: AuthMethod;
  secretHash?: string;
  createdAt: number;
  approvedAt?: number;
}

interface TokenRecord {
  clientId: string;
  expiresAt: number;
}

interface StoreFile {
  version: 1;
  clients: Record<string, ClientRecord>;
  accessTokens: Record<string, TokenRecord>;
  refreshTokens: Record<string, TokenRecord>;
}

interface CodeRecord {
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

export interface HttpOAuthOptions {
  /** The public origin, from resolvePublicUrl. */
  publicUrl: string;
  /** The server token, which approves an app. */
  ownerSecret: string;
  /** Where clients and token hashes are kept. */
  storePath: string;
  /** The MCP endpoint's path, such as /mcp. */
  mcpPath: string;
  now?: () => number;
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();
const hashToken = (token: string): string => sha256(token).toString("hex");
const newSecret = (prefix: string): string => `${prefix}${randomBytes(32).toString("base64url")}`;

function sameSecret(given: string, expectedHash: Buffer): boolean {
  return timingSafeEqual(sha256(given), expectedHash);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

class BodyTooLarge extends Error {}

function readSmallBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        req.removeAllListeners("data");
        req.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.once("error", reject);
  });
}

/** A form or JSON body as flat string fields. Anything else is empty. */
async function readParams(req: IncomingMessage): Promise<Record<string, string>> {
  const raw = await readSmallBody(req);
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function oauthError(res: ServerResponse, status: number, error: string, description: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { error, error_description: description }, headers);
}

/** A redirect URI an app may register: https, loopback http, or an app's own scheme. */
function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash || BLOCKED_REDIRECT_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return true;
}

function cleanName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100);
  return name || undefined;
}

export class HttpOAuth {
  readonly issuer: string;
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  private readonly ownerHash: Buffer;
  private readonly storePath: string;
  private readonly mcpPath: string;
  private readonly now: () => number;
  private store: StoreFile;
  private readonly codes = new Map<string, CodeRecord>();
  private failures: number[] = [];
  private registrations: number[] = [];

  constructor(options: HttpOAuthOptions) {
    this.issuer = options.publicUrl.replace(/\/+$/, "");
    this.mcpPath = options.mcpPath;
    this.resource = `${this.issuer}${options.mcpPath}`;
    this.resourceMetadataUrl = `${this.issuer}${OAUTH_PATHS.protectedResource}${options.mcpPath}`;
    this.ownerHash = sha256(options.ownerSecret);
    this.storePath = options.storePath;
    this.now = options.now ?? Date.now;
    this.store = this.load();
  }

  /** Whether this path is one of the OAuth endpoints. */
  handles(pathname: string): boolean {
    return pathname === OAUTH_PATHS.protectedResource
      || pathname === `${OAUTH_PATHS.protectedResource}${this.mcpPath}`
      || pathname === OAUTH_PATHS.authorizationServer
      || pathname === OAUTH_PATHS.register
      || pathname === OAUTH_PATHS.authorize
      || pathname === OAUTH_PATHS.token
      || pathname === OAUTH_PATHS.revoke;
  }

  /** The challenge a 401 from the MCP endpoint carries, so an app can find the sign-in. */
  wwwAuthenticate(): string {
    return `Bearer resource_metadata="${this.resourceMetadataUrl}"`;
  }

  verifyAccessToken(token: string): boolean {
    const record = this.store.accessTokens[hashToken(token)];
    return record !== undefined && record.expiresAt > this.now() && this.store.clients[record.clientId] !== undefined;
  }

  /** How many apps are approved, for the startup log. */
  get approvedClients(): number {
    return Object.values(this.store.clients).filter((client) => client.approvedAt !== undefined).length;
  }

  async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    try {
      if (pathname.startsWith("/.well-known/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return oauthError(res, 405, "invalid_request", "Use GET.", { Allow: "GET" });
        return pathname === OAUTH_PATHS.authorizationServer
          ? sendJson(res, 200, this.serverMetadata(), { "Cache-Control": "max-age=300" })
          : sendJson(res, 200, this.resourceMetadata(), { "Cache-Control": "max-age=300" });
      }
      if (pathname === OAUTH_PATHS.authorize) {
        if (req.method === "GET") return this.authorize(res, Object.fromEntries(new URL(req.url ?? "", "http://x").searchParams), false);
        if (req.method === "POST") return this.authorize(res, await readParams(req), true);
        return oauthError(res, 405, "invalid_request", "Use GET or POST.", { Allow: "GET, POST" });
      }
      if (req.method !== "POST") return oauthError(res, 405, "invalid_request", "Use POST.", { Allow: "POST" });
      if (pathname === OAUTH_PATHS.register) return this.register(res, await readSmallBody(req));
      if (pathname === OAUTH_PATHS.token) return this.token(req, res, await readParams(req));
      return this.revoke(req, res, await readParams(req));
    } catch (error) {
      if (error instanceof BodyTooLarge) return oauthError(res, 413, "invalid_request", `The body is over ${MAX_FORM_BYTES} bytes.`);
      throw error;
    }
  }

  private serverMetadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${this.issuer}${OAUTH_PATHS.token}`,
      registration_endpoint: `${this.issuer}${OAUTH_PATHS.register}`,
      revocation_endpoint: `${this.issuer}${OAUTH_PATHS.revoke}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [...AUTH_METHODS],
      revocation_endpoint_auth_methods_supported: [...AUTH_METHODS],
      authorization_response_iss_parameter_supported: true,
    };
  }

  private resourceMetadata(): Record<string, unknown> {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      bearer_methods_supported: ["header"],
      resource_name: "Brightspace MCP Server",
    };
  }

  // ---- Dynamic client registration (RFC 7591) ----

  private register(res: ServerResponse, raw: string): void {
    const now = this.now();
    this.registrations = this.registrations.filter((at) => at > now - 60 * 60 * 1000);
    if (this.registrations.length >= MAX_REGISTRATIONS_PER_HOUR) {
      return oauthError(res, 429, "invalid_request", "Too many apps registered in the last hour. Try again later.", { "Retry-After": "3600" });
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return oauthError(res, 400, "invalid_client_metadata", "The body must be a JSON object.");
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(validRedirectUri)) {
      return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must list 1 to 10 https, loopback http or app-scheme addresses.");
    }
    const method = (body.token_endpoint_auth_method ?? "client_secret_basic") as AuthMethod;
    if (!AUTH_METHODS.includes(method)) {
      return oauthError(res, 400, "invalid_client_metadata", `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}.`);
    }
    const grants = body.grant_types ?? ["authorization_code"];
    if (!Array.isArray(grants) || !grants.every((g) => g === "authorization_code" || g === "refresh_token")) {
      return oauthError(res, 400, "invalid_client_metadata", "grant_types may hold only authorization_code and refresh_token.");
    }
    const responseTypes = body.response_types ?? ["code"];
    if (!Array.isArray(responseTypes) || !responseTypes.every((t) => t === "code")) {
      return oauthError(res, 400, "invalid_client_metadata", "response_types may hold only code.");
    }

    this.prune();
    if (Object.keys(this.store.clients).length >= MAX_CLIENTS) {
      return oauthError(res, 503, "temporarily_unavailable", `${MAX_CLIENTS} apps are already registered. Remove some before adding another.`);
    }
    this.registrations.push(now);
    const clientId = `bsc_${randomBytes(16).toString("hex")}`;
    const secret = method === "none" ? undefined : newSecret("bss_");
    const name = cleanName(body.client_name);
    this.store.clients[clientId] = {
      ...(name ? { name } : {}),
      redirectUris: uris as string[],
      authMethod: method,
      ...(secret ? { secretHash: hashToken(secret) } : {}),
      createdAt: now,
    };
    this.save();
    log("INFO", `OAuth: an app registered${name ? ` as "${name}"` : ""}; it waits for approval`);
    sendJson(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      ...(name ? { client_name: name } : {}),
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: grants,
      response_types: ["code"],
    });
  }

  // ---- Authorization endpoint and the approval page ----

  private authorize(res: ServerResponse, params: Record<string, string>, submitted: boolean): void {
    const client = this.store.clients[params.client_id ?? ""];
    if (!client) {
      return this.page(res, 400, "Unknown app", "This app is not registered with this server, or its registration expired. Remove the connector in the app and add it again.");
    }
    const redirectUri = params.redirect_uri || (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
    if (!client.redirectUris.includes(redirectUri)) {
      return this.page(res, 400, "Wrong return address", "The app asked to return to an address it did not register. Nothing was approved.");
    }
    const back = (query: Record<string, string>): void => {
      const target = new URL(redirectUri);
      for (const [key, value] of Object.entries({ ...query, ...(params.state ? { state: params.state } : {}), iss: this.issuer })) {
        target.searchParams.set(key, value);
      }
      res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
      res.end();
    };
    if (params.response_type !== "code") return back({ error: "unsupported_response_type", error_description: "Only response_type=code is supported." });
    if (!params.code_challenge || params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge)) {
      return back({ error: "invalid_request", error_description: "PKCE with code_challenge_method=S256 is required." });
    }
    if (params.resource && !this.validResource(params.resource)) {
      return back({ error: "invalid_target", error_description: `This server is ${this.resource}.` });
    }

    if (!submitted) return this.consentPage(res, 200, client, redirectUri, params);
    if (params.decision === "deny") {
      log("INFO", `OAuth: the owner denied ${client.name ? `"${client.name}"` : "an app"}`);
      return back({ error: "access_denied", error_description: "The server's owner declined." });
    }
    const now = this.now();
    this.failures = this.failures.filter((at) => at > now - FAILURE_WINDOW_MS);
    if (this.failures.length >= MAX_APPROVAL_FAILURES) {
      return this.page(res, 429, "Too many wrong tokens", "Approvals are paused for 15 minutes after repeated wrong tokens. Apps already approved keep working.");
    }
    if (!sameSecret((params.owner_token ?? "").trim(), this.ownerHash)) {
      this.failures.push(now);
      log("WARN", `OAuth: a wrong server token was typed on the approval page (${this.failures.length} in 15 minutes)`);
      return this.consentPage(res, 401, client, redirectUri, params, "That is not this server's token.");
    }

    const code = newSecret("bsk_");
    this.codes.set(hashToken(code), { clientId: params.client_id, redirectUri, challenge: params.code_challenge, expiresAt: now + CODE_TTL_MS });
    for (const [key, record] of this.codes) if (record.expiresAt <= now) this.codes.delete(key);
    client.approvedAt = now;
    this.save();
    log("INFO", `OAuth: approved ${client.name ? `"${client.name}"` : "an app"} (returns to ${new URL(redirectUri).host || new URL(redirectUri).protocol})`);
    back({ code });
  }

  private validResource(resource: string): boolean {
    const given = resource.replace(/\/+$/, "");
    return given === this.resource || given === this.issuer;
  }

  private consentPage(
    res: ServerResponse, status: number, client: ClientRecord, redirectUri: string, params: Record<string, string>, error?: string,
  ): void {
    const target = new URL(redirectUri);
    const where = target.host || `${target.protocol}//`;
    const keep = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"];
    const hidden = keep
      .filter((key) => key === "redirect_uri" || params[key])
      .map((key) => `<input type="hidden" name="${key}" value="${escapeHtml(key === "redirect_uri" ? redirectUri : params[key])}">`)
      .join("");
    const body =
      `<p>An app wants to read your Brightspace courses through this server.</p>` +
      `<dl><dt>App</dt><dd>${escapeHtml(client.name ?? "(no name given)")}</dd>` +
      `<dt>Returns to</dt><dd>${escapeHtml(where)}</dd></dl>` +
      `<p class="warn">Approve only if you just added this server to that app yourself.</p>` +
      (error ? `<p class="error">${escapeHtml(error)}</p>` : "") +
      `<form method="post" action="${OAUTH_PATHS.authorize}">${hidden}` +
      `<label for="owner_token">Server token</label>` +
      `<input id="owner_token" name="owner_token" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false">` +
      `<div class="buttons"><button type="submit" name="decision" value="approve">Approve</button>` +
      `<button type="submit" name="decision" value="deny" class="secondary" formnovalidate>Deny</button></div></form>`;
    this.page(res, status, "Connect an app", body, true);
  }

  private page(res: ServerResponse, status: number, title: string, body: string, isHtml = false): void {
    const html =
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${escapeHtml(title)} · Brightspace MCP</title><style>` +
      `body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}` +
      `h1{font-size:1.4rem}dt{font-weight:600}dd{margin:0 0 .5rem;word-break:break-all}` +
      `.warn{color:#7a4b00}.error{color:#b00020;font-weight:600}label{display:block;font-weight:600;margin-top:1rem}` +
      `input[type=password]{width:100%;box-sizing:border-box;font:inherit;padding:.6rem;margin:.3rem 0 1rem}` +
      `.buttons{display:flex;gap:.5rem}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:1px solid #1a1a1a;background:#1a1a1a;color:#fff}` +
      `button.secondary{background:#fff;color:#1a1a1a}` +
      `@media (prefers-color-scheme:dark){body{background:#111;color:#eee}button{background:#eee;color:#111;border-color:#eee}button.secondary{background:#111;color:#eee}.warn{color:#f0b35a}.error{color:#ff6b81}}` +
      `</style></head><body><h1>${escapeHtml(title)}</h1>${isHtml ? body : `<p>${escapeHtml(body)}</p>`}</body></html>`;
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // No form-action: Chrome applies it to the redirect after the form
      // posts, which goes to the app. Referrer-Policy is not no-referrer,
      // which would make the browser send `Origin: null` and fail the
      // server's Origin check.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
    });
    res.end(html);
  }

  // ---- Token and revocation endpoints ----

  /** The client a token request comes from, checked against its secret if it has one. */
  private authenticateClient(req: IncomingMessage, params: Record<string, string>): string | undefined {
    let clientId = params.client_id;
    let secret = params.client_secret;
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (basic) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf-8");
      const colon = decoded.indexOf(":");
      if (colon < 0) return undefined;
      clientId = decodeURIComponent(decoded.slice(0, colon));
      secret = decodeURIComponent(decoded.slice(colon + 1));
    }
    const client = this.store.clients[clientId ?? ""];
    if (!client) return undefined;
    if (client.secretHash) {
      if (!secret || !sameSecret(secret, Buffer.from(client.secretHash, "hex"))) return undefined;
    }
    return clientId;
  }

  private token(req: IncomingMessage, res: ServerResponse, params: Record<string, string>): void {
    let clientId: string | undefined;
    try {
      clientId = this.authenticateClient(req, params);
    } catch {
      clientId = undefined;
    }
    if (!clientId) return oauthError(res, 401, "invalid_client", "Unknown app or wrong client secret.", { "WWW-Authenticate": "Basic" });
    const now = this.now();
    if (params.resource && !this.validResource(params.resource)) {
      return oauthError(res, 400, "invalid_target", `This server is ${this.resource}.`);
    }

    if (params.grant_type === "authorization_code") {
      const key = hashToken(params.code ?? "");
      const code = this.codes.get(key);
      this.codes.delete(key);
      if (!code || code.expiresAt <= now || code.clientId !== clientId) {
        return oauthError(res, 400, "invalid_grant", "The code is unknown, used or expired. Connect again.");
      }
      if (params.redirect_uri && params.redirect_uri !== code.redirectUri) {
        return oauthError(res, 400, "invalid_grant", "redirect_uri does not match the one approved.");
      }
      const verifier = params.code_verifier ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || sha256(verifier).toString("base64url") !== code.challenge) {
        return oauthError(res, 400, "invalid_grant", "code_verifier does not match the code_challenge.");
      }
      return this.issueTokens(res, clientId);
    }

    if (params.grant_type === "refresh_token") {
      const key = hashToken(params.refresh_token ?? "");
      const record = this.store.refreshTokens[key];
      if (!record || record.expiresAt <= now || record.clientId !== clientId) {
        return oauthError(res, 400, "invalid_grant", "The refresh token is unknown, used or expired. Connect again.");
      }
      delete this.store.refreshTokens[key];
      return this.issueTokens(res, clientId);
    }

    return oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  private issueTokens(res: ServerResponse, clientId: string): void {
    const now = this.now();
    const access = newSecret("bsa_");
    const refresh = newSecret("bsr_");
    this.store.accessTokens[hashToken(access)] = { clientId, expiresAt: now + ACCESS_TOKEN_TTL_MS };
    this.store.refreshTokens[hashToken(refresh)] = { clientId, expiresAt: now + REFRESH_TOKEN_TTL_MS };
    this.prune();
    this.save();
    sendJson(res, 200, {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refresh,
    });
  }

  /** RFC 7009: always 200, whether or not the token was known. */
  private revoke(req: IncomingMessage, res: ServerResponse, params: Record<string, string>): void {
    let clientId: string | undefined;
    try {
      clientId = this.authenticateClient(req, params);
    } catch {
      clientId = undefined;
    }
    if (!clientId) return oauthError(res, 401, "invalid_client", "Unknown app or wrong client secret.", { "WWW-Authenticate": "Basic" });
    const key = hashToken(params.token ?? "");
    for (const table of [this.store.accessTokens, this.store.refreshTokens]) {
      if (table[key]?.clientId === clientId) delete table[key];
    }
    this.save();
    res.writeHead(200, { "Cache-Control": "no-store" });
    res.end();
  }

  // ---- Storage ----

  /** Drop expired tokens, apps never approved within a day, and apps whose last refresh token expired. */
  private prune(): void {
    const now = this.now();
    for (const table of [this.store.accessTokens, this.store.refreshTokens]) {
      for (const [key, record] of Object.entries(table)) if (record.expiresAt <= now) delete table[key];
    }
    const live = new Set(Object.values(this.store.refreshTokens).map((record) => record.clientId));
    for (const [id, client] of Object.entries(this.store.clients)) {
      const stale = client.approvedAt === undefined
        ? client.createdAt <= now - UNAPPROVED_CLIENT_TTL_MS
        : !live.has(id) && client.approvedAt <= now - REFRESH_TOKEN_TTL_MS;
      if (stale) delete this.store.clients[id];
    }
  }

  private load(): StoreFile {
    const empty: StoreFile = { version: 1, clients: {}, accessTokens: {}, refreshTokens: {} };
    let raw: string;
    try {
      raw = fs.readFileSync(this.storePath, "utf-8");
    } catch {
      return empty;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoreFile>;
      if (parsed.version !== 1) throw new Error(`version ${String(parsed.version)}`);
      return {
        version: 1,
        clients: parsed.clients ?? {},
        accessTokens: parsed.accessTokens ?? {},
        refreshTokens: parsed.refreshTokens ?? {},
      };
    } catch (error) {
      log("WARN", `OAuth: ${this.storePath} could not be read (${(error as Error).message}); every app must connect again`);
      return empty;
    }
  }

  private save(): void {
    const dir = path.dirname(this.storePath);
    fs.mkdirSync(dir, { recursive: true, ...(process.platform === "win32" ? {} : { mode: 0o700 }) });
    const temp = `${this.storePath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.store), { mode: 0o600 });
    fs.renameSync(temp, this.storePath);
  }
}

/** Where approved apps and token hashes are kept: next to config.json. */
export function defaultOAuthStorePath(): string {
  return path.join(os.homedir(), ".brightspace-mcp", "http-oauth.json");
}
