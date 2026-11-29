---
name: study-plan
description: Use when a student asks for a study plan, schedule, or help deciding what to work on over the next days or weeks, based on their Brightspace due dates and calendar. Covers which tools to call, how to order the work, and how to say what could not be read.
---

# Building a study plan

Reads only. The plan is advice built from what Brightspace lists. Brightspace holds no study hours, so do not invent how long things take: ask the student, or label a time as your guess.

## Steps

1. Pick the window. Seven days unless the student names another, up to 90. Use it as `daysAhead` for the due dates.
2. Call `get_upcoming_due_dates` with `daysAhead` for assignments, quizzes and discussion deadlines. Leave `courseId` out for every course.
3. Call `get_calendar_events` for the same window (`from` and `to`, ISO 8601 with offset) for exams, labs and other scheduled events.
4. For a large item, `get_assignments` with its `courseId` shows submission status, so work already handed in is not planned again. `get_syllabus` or `get_course_content` can give the scope of an exam.

## How to build it

- Group the work by day. Put the heaviest or most time-sensitive items earliest.
- Leave a buffer day before anything that looks like an exam.
- Call out any day with more due than looks reasonable, and suggest moving work earlier.
- Skip items already submitted, and say you did.
- Ask about anything the student must fit in that Brightspace cannot show, such as work or travel, before fixing the plan.

## Say what could not be read

A plan is only as complete as what was read. Never report something that could not be read as if there were none.

- `hiddenCourseIds` in a notice, a failed course named by `get_calendar_events`, `authPending`, or a `submissionStatus` of `unknown`: name those courses or items and say the plan may be missing them. Offer to call again with that `courseId`.
- A day with nothing listed is "nothing found", not "free", unless every course was read.
- A due date of null is unknown. Do not place it silently.

## When sign-in is needed

Follow the `sign-in-help` skill, then repeat the call. Never ask for a password or a code in the chat.
