import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import dashboard from "../../telemetry/dashboard-worker.mjs";
import worker from "../../telemetry/worker.mjs";
import { headings } from "../../telemetry/dashboard-html.mjs";

const team = "team.example.cloudflareaccess.com";
const aud = "app-tag";
const owner = "owner@example.test";
const today = new Date().toISOString().slice(0, 10);
const keys = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" };

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
async function token(claims: object = {}, signer = keys.privateKey, header: object = { alg: "RS256", kid: "k1" }) {
  const body = `${encode(header)}.${encode({ iss: `https://${team}`, aud: [aud], email: owner, exp: Date.now() / 1000 + 600, ...claims })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(signature).toString("base64url")}`;
}

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("telemetry/schema.sql", "utf8"));
  const DB = {
    prepare: (sql: string) => ({ sql }),
    batch: async (statements: { sql: string }[]) => statements.map(({ sql }) => ({ success: true, results: db.prepare(sql).all() })),
  };
  return { db, DB };
}

const env = (DB: unknown) => ({ DB, ACCESS_TEAM: team, ACCESS_AUD: aud, OWNER_EMAIL: owner });
const get = (headers: Record<string, string> = {}, method = "GET", path = "/") =>
  new Request("https://dashboard.example.test" + path, { method, headers });

describe("private dashboard page", () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(url).toBe(`https://${team}/cdn-cgi/access/certs`);
    return Response.json({ keys: [jwk] });
  }));

  it("shows every table, with sign-in approval waits as pending, to a valid Access token", async () => {
    const { db, DB } = database();
    const row = { kind: "auth", name: "signIn", reason: "mfaPending", duration: "lt100ms", count: 4 };
    await worker.fetch(new Request("https://example.test/v1/counts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        v: 1, day: today, batch: crypto.randomUUID(), installation: crypto.randomUUID(), version: "8.3.4", client: "codex-cli",
        os: "macos", nodeMajor: 22, protocol: "legacy", rows: [{ ...row, outcome: "error" }, { ...row, outcome: "success", reason: "none" }],
      }),
    }), { DB: { prepare: (sql: string) => ({ bind: (...values: never[]) => () => db.prepare(sql).run(...values) }), batch: (writes: (() => void)[]) => writes.forEach(write => write()) } });
    const response = await dashboard.fetch(get({ "cf-access-jwt-assertion": await token() }), env(DB));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
    for (const heading of headings) expect(html).toContain(`<h2>${heading}</h2>`);
    const outcomes = db.prepare("SELECT outcome, reason, calls FROM daily_counts WHERE name = 'signIn' ORDER BY outcome").all();
    expect(outcomes).toEqual([{ outcome: "pending", reason: "mfaPending", calls: 4 }, { outcome: "success", reason: "none", calls: 4 }]);
    db.close();
  });

  it("refuses everyone without a token this Access application signed", async () => {
    const { db, DB } = database();
    const good = await token();
    const [head, body] = good.split(".");
    const cases: [string, Record<string, string>, object?][] = [
      ["no token", {}],
      ["garbage", { "cf-access-jwt-assertion": "a.b.c" }],
      ["wrong key", { "cf-access-jwt-assertion": await token({}, other.privateKey) }],
      ["wrong audience", { "cf-access-jwt-assertion": await token({ aud: ["another-app"] }) }],
      ["wrong issuer", { "cf-access-jwt-assertion": await token({ iss: "https://evil.example" }) }],
      ["expired", { "cf-access-jwt-assertion": await token({ exp: Date.now() / 1000 - 5 }) }],
      ["not yet valid", { "cf-access-jwt-assertion": await token({ nbf: Date.now() / 1000 + 3600 }) }],
      ["unsigned", { "cf-access-jwt-assertion": `${encode({ alg: "none" })}.${body}.` }],
      ["tampered claims", { "cf-access-jwt-assertion": `${head}.${encode({ iss: `https://${team}`, aud: [aud], exp: 9e9, email: owner })}.${good.split(".")[2]}` }],
    ];
    for (const [name, headers] of cases) {
      const response = await dashboard.fetch(get(headers), env(DB));
      expect(response.status, name).toBe(403);
      expect(await response.text(), name).not.toContain("<table>");
    }
    db.close();
  });

  it("refuses everyone but the owner, even when Access signed them in", async () => {
    const { db, DB } = database();
    const open = async (claims: object, OWNER_EMAIL = owner) =>
      (await dashboard.fetch(get({ "cf-access-jwt-assertion": await token(claims) }), { ...env(DB), OWNER_EMAIL })).status;
    expect(await open({ email: "Owner@Example.test" })).toBe(200);
    expect(await open({}, " Owner@example.test\n")).toBe(200);
    for (const email of ["someone@example.test", `x${owner}`, `${owner}.evil.test`, "", null, [owner], { [owner]: true }, undefined]) {
      expect(await open({ email }), JSON.stringify(email)).toBe(403);
    }
    expect(await open({ email: "KIM@example.test" }, "kim@example.test")).toBe(200);
    expect(await open({ email: "\u212Aim@example.test" }, "kim@example.test")).toBe(403);
    // A service token carries a common name and no email.
    expect(await open({ email: undefined, sub: "", common_name: owner })).toBe(403);
    for (const unset of ["", " \n"]) {
      expect(await open({}, unset)).toBe(403);
      expect(await open({ email: unset }, unset)).toBe(403);
    }
    db.close();
  });

  it("stays closed when Access is not configured and serves nothing else", async () => {
    const { db, DB } = database();
    const headers = { "cf-access-jwt-assertion": await token() };
    expect((await dashboard.fetch(get(headers), { DB })).status).toBe(403);
    expect((await dashboard.fetch(get(headers), { DB, ACCESS_TEAM: team })).status).toBe(403);
    expect((await dashboard.fetch(get(headers), { DB, ACCESS_TEAM: team, ACCESS_AUD: aud })).status).toBe(403);
    expect((await dashboard.fetch(get(headers, "POST"), env(DB))).status).toBe(404);
    expect((await dashboard.fetch(get(headers, "GET", "/v1/counts"), env(DB))).status).toBe(404);
    db.close();
  });
});
