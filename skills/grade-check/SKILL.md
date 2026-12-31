---
name: grade-check
description: Use when a student asks how they are doing, to check or audit their grades, what is missing or ungraded, why they lost points, or what score they need. Covers reading grades with assignments and rubric feedback, flagging gaps, what-if estimates, and never treating an unread course as having no grades.
---

# Checking grades

Reads only. Use it for one course or all of them.

## Steps

1. Call `get_my_grades`. Pass `courseId` for one course, or leave it out for all. If a name was given, find the id with `get_my_courses`. If automatic sign-in is pending, follow the bounded recovery guidance below before continuing.
2. Call `get_assignments` with the same `courseId` and cross-reference the two:
   - an assignment or quiz with no grade returned by the API;
   - a score well below the student's own average or the class average, when the answer carries one;
   - a `gradeOnly` row: a gradebook column that matches no assignment, such as a proctored exam. It is real, so list it.
3. To explain a score, read the feedback on the row first. Then call `get_assignment_rubric` with `courseId` and `assignmentId` (the folder id from `get_assignments`) for the criteria, levels and the student's outcome per criterion.
4. With no `courseId`, label every finding with its course name and summarize per course before giving an overall picture.

## What-if and what is missing

For a missing-credit check, explain that both tools can miss rows in the gradebook, including zeros. Give the student each course's `gradeUrl` to verify in a browser. A missing row does not prove the item is absent. Never infer a missed submission from a zero or a missing grade.

No tool computes a grade for you. Work from the weights and points the gradebook returns, show the arithmetic, and call the result an estimate. If the course does not return weights or a total, say you cannot compute it rather than guessing a scheme. "What do I need on the final" is an estimate, not a promise.

## Say what could not be read

Never treat an unread course as a course with no grades, and a missing comment as no feedback.

- `restrictedCourses` (the school blocks grade reads there), `failedCourses`, `hiddenCourseIds`, and `unreadCourses` or `assignmentListUnavailable` on assignments: name each course and say its grades or assignments were not read. Give the `gradeUrl` so the student can open the gradebook. For a hidden course, offer to call again with that `courseId`.
- `submissionStatus` of `unknown` is not "not submitted". It means Brightspace did not answer.
- A null comment or a `feedbackStatusNote` does not prove no feedback exists. Some quiz feedback sits on a page the server cannot read, so point the student to the `feedbackUrl`.
- An unread course (`authPending`) is unknown. Keep any readable grades. If automatic sign-in is pending during an unattended check, retry the same call now at most once, alone; if still pending, report what was unread and pause. A returned `authPending` marker is not successful data recovery. Follow different sign-in or refusal guidance if returned.
- Close with a line on what the check did not cover.

## When sign-in is needed

Follow the `sign-in-help` skill and the bounded retry guidance above for automatic sign-in. Never ask for a password or a code in the chat, and never answer as if the grades were empty while sign-in is unfinished.
