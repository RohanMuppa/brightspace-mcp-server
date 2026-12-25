import { describe, expect, it } from "vitest";
import { jsonResponse, reply } from "./fixtures.js";

describe("API reply fixture", () => {
  it("matches the native Response.ok success range", () => {
    const statuses = [200, 204, 299, 300, 301, 302, 304, 307, 308, 399, 400, 500, 599];
    const native = statuses.map((status) => `${status}:${new Response(null, { status }).ok}`).join("|");
    const fixture = statuses.map((status) => `${status}:${reply(null, status).ok}`).join("|");
    expect(native).toBe("200:true|204:true|299:true|300:false|301:false|302:false|304:false|307:false|308:false|399:false|400:false|500:false|599:false");
    expect(fixture).toBe(native);
  });

  it("keeps successful status, headers and synthetic JSON body helpers", async () => {
    const body = { message: "Synthetic" };
    const explicit = reply(body, 201, { "content-type": "application/json", "x-fixture": "yes" });
    const implicit = jsonResponse(body);

    for (const [response, status] of [[explicit, 201], [implicit, 200]] as const) {
      expect(response.ok).toBe(true);
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.text()).toBe(JSON.stringify(body));
      expect(await response.json()).toBe(body);
    }
    expect(explicit.headers.get("x-fixture")).toBe("yes");
  });
});
