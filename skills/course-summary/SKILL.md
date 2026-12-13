---
name: course-summary
description: Use when a student asks for an overview or summary of one Brightspace course, meaning what it covers, how it is organised, what is outstanding, and how they stand. Covers the syllabus, content outline, assignments and grades, and how to say what could not be read.
---

# Summarizing one course

Reads only. It is always about exactly one course, so you need its id. Call `get_my_courses` if the student named the course instead.

## Steps

1. `get_syllabus` with `courseId`: the course description and policies. It can come back empty or fail; say which. For a Simple Syllabus course the text is in `simpleSyllabus.markdown`. If its `matchConfidence` is `likely`, say the student should confirm it is their section. Any other `simpleSyllabus` status means the syllabus was not read, not that there is none.
2. `get_course_content` with `courseId`: the module and topic outline. For large courses, start with `maxDepth` 1 or 2. If `truncated` is true, call the outline partial. To expand a skipped module, use `moduleTitle` and omit `maxDepth`.
3. `get_assignments` with `courseId`: what is assigned, due dates, and submission status.
4. Call `get_my_grades` with `courseId` for scores. The API can omit rows, including zeros. Verify missing credit in the browser at `gradeUrl`.
5. Put it together: what the course covers, how it is structured, what is outstanding, and how the grades look so far.

To look for one topic across the course, use `search_course` instead of reading every module.

## Say what could not be read

Never report something that could not be read as if there were none.

- A module the outline could not read, a syllabus that failed, `assignmentListUnavailable`, a `submissionStatus` of `unknown`, or a grade read that was refused: say which part is missing and that the summary is partial.
- Do not use `modifiedSince` here: it hides older items by design, and a file missing from a filtered outline is not a file the course lacks.
- No comment is not no feedback; point to the `feedbackUrl`.
- Close with one line on what the summary did not cover.

## When sign-in is needed

Follow the `sign-in-help` skill, then repeat the call. Never ask for a password or a code in the chat. To save the course's files, use the `download-course` skill.
