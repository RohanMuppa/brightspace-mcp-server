import { describe, it, expect } from "vitest";
import { assignmentUrl, quizUrl, discussionUrl } from "../../src/utils/deep-links.js";

const BASE = "https://brightspace.example.edu";

describe("deep-links", () => {
  it.each([
    ["dropbox submit-files", assignmentUrl, 678, "/d2l/lms/dropbox/user/folder_submit_files.d2l?db=678&grpid=0&ou=12345"],
    ["quiz summary", quizUrl, 91, "/d2l/lms/quizzing/user/quiz_summary.d2l?qi=91&ou=12345"],
    ["discussion topic", discussionUrl, 42, "/d2l/le/12345/discussions/topics/42/View"],
  ])("builds the %s url", (_, url, id, expected) => {
    expect(url(BASE, 12345, id)).toBe(BASE + expected);
  });

  it("strips a trailing slash from baseUrl", () => {
    expect(assignmentUrl(`${BASE}/`, 1, 2)).toBe(BASE + "/d2l/lms/dropbox/user/folder_submit_files.d2l?db=2&grpid=0&ou=1");
    expect(quizUrl(`${BASE}/`, 1, 2)).toBe(BASE + "/d2l/lms/quizzing/user/quiz_summary.d2l?qi=2&ou=1");
    expect(discussionUrl(`${BASE}/`, 1, 2)).toBe(BASE + "/d2l/le/1/discussions/topics/2/View");
  });
});

