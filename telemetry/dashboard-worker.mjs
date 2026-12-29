import { render } from "./dashboard-html.mjs";
import sql from "./dashboard.sql";

const queries = sql.split(";").map(query => query.trim()).filter(Boolean);
const headers = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const decode = text => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
const json = text => JSON.parse(new TextDecoder().decode(decode(text)));
let signing = { team: "", fetched: 0, keys: new Map() };

async function keyFor(team, kid) {
  if (signing.team !== team || (!signing.keys.has(kid) && Date.now() - signing.fetched > 60_000)) {
    const response = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!response.ok) throw new Error("certificates unavailable");
    const { keys } = await response.json();
    signing = { team, fetched: Date.now(), keys: new Map(keys.map(jwk => [jwk.kid, jwk])) };
  }
  const jwk = signing.keys.get(kid);
  if (!jwk) throw new Error("unknown signing key");
  return crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

// Access already gates this hostname. Checking its signed token and the owner's
// email here keeps the data private if the Access application is ever removed,
// misconfigured or opened to more people.
async function isOwner(request, { ACCESS_TEAM, ACCESS_AUD, OWNER_EMAIL }) {
  const token = request.headers.get("cf-access-jwt-assertion");
  const owner = OWNER_EMAIL?.trim().toLowerCase();
  if (!token || !ACCESS_TEAM || !ACCESS_AUD || !owner) return false;
  try {
    const [head, body, signature] = token.split(".");
    const header = json(head);
    const claims = json(body);
    const now = Date.now() / 1000;
    const audiences = [claims.aud].flat();
    return header.alg === "RS256" && claims.iss === `https://${ACCESS_TEAM}` && audiences.includes(ACCESS_AUD) &&
      // Plain ASCII only: lowercasing turns the Kelvin sign into a "k".
      typeof claims.email === "string" && /^[!-~]+$/.test(claims.email) && claims.email.toLowerCase() === owner &&
      claims.exp > now && !(claims.nbf > now + 60) &&
      await crypto.subtle.verify("RSASSA-PKCS1-v1_5", await keyFor(ACCESS_TEAM, header.kid),
        decode(signature), new TextEncoder().encode(`${head}.${body}`));
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/" || !["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 404 });
    if (!(await isOwner(request, env))) return new Response("This page is private.", { status: 403, headers });
    const results = await env.DB.batch(queries.map(query => env.DB.prepare(query)));
    return new Response(request.method === "HEAD" ? null : render(results, new Date(), "Live"), { headers });
  },
};
