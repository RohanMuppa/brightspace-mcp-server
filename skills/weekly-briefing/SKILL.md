---
name: weekly-briefing
description: Use when a student asks what is due this week, what is new, or for a briefing or rundown across their Brightspace courses (deadlines, exams, announcements, grade changes). Covers which tools to call, how to lay the answer out, and how to say what could not be read.
---

# A weekly briefing across all courses

Reads only. Nothing in Brightspace is changed. Call these tools with no `courseId` so every enrolled course is covered, and run them together when you can.

## Steps

1. `get_upcoming_due_dates` with `daysAhead` 7: assignments, quizzes and discussions due, each with a `dueIn` text.
2. `get_calendar_events` for the next 7 days: exams, labs and other scheduled events. Leave `from` and `to` out for the default week, or set them both for another window.
3. `get_announcements` with `modifiedSince` set to 7 days ago: what course staff posted or edited. If the answer says more remain (`pagination.nextOffset` is not null), page on with the same arguments.
4. `get_my_grades`: call out a grade that changed or an item that newly posted a score. The server keeps no history, so only say a grade is new when the student or an earlier answer in this chat gives something to compare it with. Otherwise list recent scores as "posted", not "changed".
5. If a course needs detail, `get_assignments` with its `courseId` adds submission status and feedback.

## How to lay it out

- Lead with anything due in the next 48 hours, then the rest of the week.
- Group by course, using the course names from the answers (`get_my_courses` if you need them).
- Mark announcements and grade changes that need a reply or a decision from the student.
- Each deadline appears once. The due-date list already drops calendar events made from an assignment or quiz.

## Say what could not be read

Never report something that could not be read as if there were none. A week with "nothing due" is only true when every course was read.

- `hiddenCourseIds`, `unreadCourses`, `failedCourses`, `restrictedCourses`, a failed course named in a second text block of `get_calendar_events`, or `coverageComplete` false on announcements: name those courses and say they were not checked. Offer to call again with that `courseId`; naming a course ignores the hidden-course settings.
- A course whose data is still loading (`authPending`) is unknown, not empty. Tell the student it is still loading and ask again shortly.
- Close with one line on what the briefing did not cover.

## When sign-in is needed

If any answer asks for sign-in or shows an approval number, follow the `sign-in-help` skill, then repeat the call. Do not brief from the courses that did answer as if they were all of them. Never ask for a password or a code in the chat.
