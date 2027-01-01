import { describe, it, expect } from "vitest";
import { stripD2lSessionParams } from "../../src/utils/session-params.js";

describe("stripD2lSessionParams", () => {
  it("removes session params case-insensitively from a relative URL, keeping routing params", () => {
    expect(
      stripD2lSessionParams(
        "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&D2LSESSIONVAL=a&type=lti&d2lsecuresessionval=b&rcode=x&_=123"
      )
    ).toBe("/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=x");
  });

  it("handles absolute URLs and preserves the fragment", () => {
    expect(stripD2lSessionParams("https://d2l.example.edu/x?d2lSessionVal=a&ou=1#top")).toBe(
      "https://d2l.example.edu/x?ou=1#top"
    );
  });

  it("drops the '?' when only session params were present", () => {
    expect(stripD2lSessionParams("/x?d2lSessionVal=a&d2lSecureSessionVal=b")).toBe("/x");
  });

  it("leaves URLs without session params unchanged", () => {
    expect(stripD2lSessionParams("/x?ou=1&type=lti")).toBe("/x?ou=1&type=lti");
    expect(stripD2lSessionParams("/x#frag?d2lSessionVal=a")).toBe("/x#frag?d2lSessionVal=a");
  });

  it("matches percent-encoded session names without rewriting retained fields", () => {
    const encode = (name: string) =>
      Array.from(name, (ch) => `%${ch.charCodeAt(0).toString(16)}`).join("");
    const session = encode("D2L") + "SESSIONVAL";
    const secure = encode("d2lSecureSessionVal");
    const cache = encode("_");
    const discarded = `${session}=placeholder&${secure}&${cache}=placeholder`;
    const mixed = `/synthetic?route=a%2fb&${discarded}&route=a+b&d2lSessionVal=placeholder&other%3dname=x=y#top`;
    const only = `/synthetic?${discarded}#top`;
    expect([stripD2lSessionParams(mixed), stripD2lSessionParams(only)].join("|")).toBe(
      "/synthetic?route=a%2fb&route=a+b&other%3dname=x=y#top|/synthetic#top",
    );
  });

  it("keeps malformed and nonmatching names, encoded values, and fragments literal", () => {
    const name = "d2lSessionVal";
    const encoded = `%${name.charCodeAt(0).toString(16)}${name.slice(1)}`;
    const twice = encodeURIComponent(encoded);
    const query = `other%2fname=x%ZZ&bad%ZZ=placeholder&bad%FF=placeholder&${twice}=placeholder&note=${encoded}`;
    const raw = `/synthetic?${query}#fragment?name=placeholder`;
    const fragmentOnly = `/synthetic#fragment?${encoded}=placeholder`;
    expect(stripD2lSessionParams(raw)).toBe(raw);
    expect(stripD2lSessionParams(fragmentOnly)).toBe(fragmentOnly);
  });
});
