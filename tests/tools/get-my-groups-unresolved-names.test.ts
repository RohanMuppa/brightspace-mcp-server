import { expect, it, vi } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { registerGetMyGroups } from "../../src/tools/get-my-groups.js";
import { captureTool, le, lp } from "./tool-fixtures.js";

vi.mock("../../src/utils/update-checker.js", () => ({ getUpdateNotice: vi.fn(() => null) }));

const courseId = 101;
const myId = 42;
const whoami = lp("/users/whoami");
const categories = lp(`/${courseId}/groupcategories/`);
const groupsPath = (categoryId: number) => lp(`/${courseId}/groupcategories/${categoryId}/groups/`);
const classlist = le(courseId, "/classlist/paged/");
const ttl = { ttl: 3_600_000 };
const first = { GroupCategoryId: 1, Name: "Synthetic project" };
const unread = { GroupCategoryId: 2, Name: "Synthetic unread category" };
const classlistUser = (Identifier: number | string, DisplayName: string) => ({
  Identifier, DisplayName, Email: null, FirstName: null, LastName: null,
  RoleId: null, ClasslistRoleDisplayName: "Student", IsOnline: false, LastAccessed: null,
});
const me = classlistUser(String(myId), "Synthetic member A");
const peer = classlistUser(7, "Synthetic member B");
const other = classlistUser("99", "Synthetic member C");
const namesNote =
  "Some group member names could not be resolved from the classlist response; their user IDs are still listed. " +
  "A null name alone does not say whether a member is anonymous.";
const unreadNote =
  'Couldn\'t read the groups in "Synthetic unread category", so any group the current user has there is not listed.';

async function run(visible: ReturnType<typeof classlistUser>[], unreadCategory = false, repeatedPage = false) {
  const get = vi.fn(async (request: string, _options: { ttl: number }) => {
    if (request === whoami) return { Identifier: String(myId) };
    if (request === categories) return unreadCategory ? [first, unread] : [first];
    if (request === groupsPath(1)) return [
      { GroupId: 10, Name: "Synthetic group", Code: "SYN", Enrollments: [myId, 7, 99] },
      { GroupId: 11, Name: "Other group", Enrollments: [77, 88] },
    ];
    if (request === groupsPath(2) && unreadCategory) throw new ApiError(403, request, "Forbidden");
    if (request === classlist) {
      return repeatedPage ? { Objects: visible.slice(0, 1), Next: "p2" } : { Objects: visible, Next: null };
    }
    if (request === classlist + "?bookmark=p2" && repeatedPage) {
      return { Objects: visible.slice(1), Next: "p2" };
    }
    throw new Error("Unexpected synthetic group request");
  });
  const getPage = vi.fn(async () => { throw new Error("Unexpected synthetic member page request"); });
  const { call } = captureTool(server => registerGetMyGroups(server, { le, lp, get, getPage } as any));
  const response = await call({ courseId });
  expect(response.isError).toBeUndefined();
  expect(response.content).toHaveLength(1);
  expect(get.mock.calls).toStrictEqual([
    [whoami, ttl], [categories, ttl], [groupsPath(1), ttl],
    ...(unreadCategory ? [[groupsPath(2), ttl]] : []), [classlist, ttl],
    ...(repeatedPage ? [[classlist + "?bookmark=p2", ttl]] : []),
  ]);
  expect(getPage).not.toHaveBeenCalled();
  const { note, ...payload } = JSON.parse(response.content[0].text);
  return { note, payload };
}

const expectedGroup = (lastName: string | null) => ({
  categoryId: 1, categoryName: "Synthetic project", groupId: 10,
  groupName: "Synthetic group", groupCode: "SYN",
  members: [
    { userId: myId, name: "Synthetic member A" },
    { userId: 7, name: "Synthetic member B" },
    { userId: 99, name: lastName },
  ],
});

it("explains unresolved member names without changing known names or membership", async () => {
  const complete = await run([me, peer]);
  const repeated = await run([me, peer], false, true);
  expect(complete.payload).toStrictEqual({ courseId, groups: [expectedGroup(null)] });
  expect(repeated).toStrictEqual(complete);
  expect(complete.note ?? "").toBe(namesNote);
});

it("keeps the unread-category notice first when a listed member name is unresolved", async () => {
  const { note, payload } = await run([me, peer], true);
  expect(payload).toStrictEqual({ courseId, groups: [expectedGroup(null)], unreadCategories: [unread.Name] });
  expect(note).toBe(unreadNote + " " + namesNote);
});

it("does not add a name note when the readable classlist resolves every listed member", async () => {
  const { note, payload } = await run([me, peer, other]);
  expect(payload).toStrictEqual({ courseId, groups: [expectedGroup("Synthetic member C")] });
  expect(note).toBeUndefined();
});
