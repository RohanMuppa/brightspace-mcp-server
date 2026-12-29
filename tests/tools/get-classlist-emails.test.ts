import { describe, it, expect } from "vitest";
import { courseTool, parse } from "./tool-fixtures.js";
import { registerGetClasslistEmails } from "../../src/tools/get-classlist-emails.js";

/**
 * The paged classlist points at its next page with Next. Reading only the
 * first page used to hide everyone after it behind a warning.
 */

const COURSE_ID = 101;

const user = (name: string) => ({
  Identifier: name.length,
  DisplayName: name,
  Email: `${name}@example.edu`,
  ClasslistRoleDisplayName: "Student",
});

const setup = (respond: (path: string) => unknown) => courseTool(registerGetClasslistEmails, respond);

describe("get_classlist_emails pagination", () => {
  it("returns everyone across both pages", async () => {
    const { call, requested } = setup((path) =>
      path.includes("bookmark=b1")
        ? { Objects: [user("grace")], Next: null }
        : { Objects: [user("ada")], Next: "b1" }
    );

    const result = await call({ courseId: COURSE_ID });
    const emails = parse(result);

    expect(emails.map((e: { name: string }) => e.name)).toEqual(["ada", "grace"]);
    expect(requested).toHaveLength(2);
  });
});

describe("get_classlist_emails with an incomplete class list", () => {
  it.each([
    ["a first page without a list", (path: string) => path.includes("bookmark=") ? { Objects: [user("ada")], Next: null } : { Next: "two" }],
    ["a next page outside the Brightspace API", () => ({ Objects: [user("ada")], Next: "https://elsewhere.example/page" })],
  ])("keeps the array and says people may be missing after %s", async (_, respond) => {
    const result = await setup(respond).call({ courseId: COURSE_ID });

    expect(parse(result)).toEqual([{ name: "ada", email: "ada@example.edu", role: "Student" }]);
    expect(result.content).toHaveLength(2);
    expect(result.content[1].text).toContain("people may be missing");
  });
});

describe("get_classlist_emails hidden emails", () => {
  const hiddenUser = (name: string) => ({ ...user(name), Email: null });

  it("lists visible emails and says how many people were left out", async () => {
    const { call } = setup(() => ({
      Objects: [user("ada"), hiddenUser("bob"), hiddenUser("cy")],
      Next: null,
    }));

    const result = await call({ courseId: COURSE_ID });
    const emails = parse(result);

    expect(emails.map((e: { name: string }) => e.name)).toEqual(["ada"]);
    expect(result.content[1].text).toBe(
      "2 of 3 people in this course have no email visible to you (Brightspace hides it), so they are not listed."
    );
  });

  it("does not report an all-hidden course as empty", async () => {
    const { call } = setup(() => ({ Objects: [hiddenUser("bob")], Next: null }));

    const result = await call({ courseId: COURSE_ID });

    expect(parse(result)).toEqual([]);
    expect(result.content[1].text).toBe(
      "1 of 1 person in this course has no email visible to you (Brightspace hides it), so they are not listed."
    );
  });

  it("adds no notice when every email is visible", async () => {
    const { call } = setup(() => ({ Objects: [user("ada")], Next: null }));

    const result = await call({ courseId: COURSE_ID });

    expect(result.content).toHaveLength(1);
  });
});
