import { describe, expect, it } from "vitest";
import { enrollmentItem, enrollmentPage, enrollments } from "./course-tool-fixtures.js";

describe("course enrollment fixtures", () => {
  it("keeps each response row independent of the source course and other rows", () => {
    const course = { Id: 777, Name: "Synthetic", Code: "synth" };
    const rows = enrollments(course, course).Items;
    const page = enrollmentPage(course, false, "next");
    const direct = enrollmentItem(course);
    rows[0].OrgUnit.Name = "Changed";
    rows[0].Access.IsActive = false;

    const untouched = [course.Name, rows[1].OrgUnit.Name, page.Items[0].OrgUnit.Name, direct.OrgUnit.Name].join("|");
    expect(untouched).toBe("Synthetic|Synthetic|Synthetic|Synthetic");
    expect(rows[0].OrgUnit.Name).toBe("Changed");
    expect(rows[1].Access.IsActive).toBe(true);
    expect(enrollments(course).Items[0].OrgUnit.Name).toBe("Synthetic");
  });

  it("preserves the course fields, activity flags and page bookmark", () => {
    const course = { Id: 777, Name: "Synthetic", Code: "synth" };
    const active = enrollmentItem(course);
    expect(active).toEqual({
      OrgUnit: course,
      Access: { ClasslistRoleName: "Student", IsActive: true, LastAccessed: null },
    });
    expect(enrollments(course)).toEqual({ Items: [active] });
    expect(enrollmentPage(course, false, "next")).toEqual({
      Items: [{ ...active, Access: { ...active.Access, IsActive: false } }],
      PagingInfo: { HasMoreItems: true, Bookmark: "next" },
    });
    expect(enrollmentPage(course, true)).toEqual({
      Items: [active],
      PagingInfo: { HasMoreItems: false, Bookmark: "" },
    });
  });
});
