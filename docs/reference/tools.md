# Tool reference

For anyone who needs the exact behaviour of a tool: each tool the server registers, its arguments, the fields it returns, and its limits. A running agent never reads this file, only the tool descriptions and answers. Tool names and existing response fields are stable, and any change must be additive, as [STABILITY.md](../../STABILITY.md) sets out.

Tool calls are counted in [usage reports](../sign-in.md#usage-reports), which are on by default. Arguments and answers are never sent.

| Tool | Purpose |
|------|---------|
| [`get_my_courses`](#get_my_courses) | Enrolled courses, with enrollment start and end dates |
| [`get_my_grades`](#get_my_grades) | Grades for one course or all courses |
| [`get_upcoming_due_dates`](#get_upcoming_due_dates) | Due dates across courses in a window |
| [`export_due_dates_calendar`](#export_due_dates_calendar) | Save unfinished deadlines as a calendar (.ics) file |
| [`get_calendar_events`](#get_calendar_events) | Course calendar events in a window |
| [`get_assignments`](#get_assignments) | Assignments and quizzes with due dates and submission status |
| [`get_assignment_rubric`](#get_assignment_rubric) | Rubric for a dropbox assignment, with your outcome per criterion |
| [`get_assignment_files`](#get_assignment_files) | Read the files attached to an assignment as text |
| [`get_rubrics_for_object`](#get_rubrics_for_object) | Full rubric table for a dropbox folder |
| [`get_announcements`](#get_announcements) | Recent announcements, with their attachments |
| [`get_announcement_files`](#get_announcement_files) | Read the files attached to an announcement as text |
| [`get_discussions`](#get_discussions) | Discussion forums and recent posts |
| [`get_course_content`](#get_course_content) | Module tree and content topics |
| [`search_course`](#search_course) | Keyword search across course content, announcements and discussions |
| [`get_syllabus`](#get_syllabus) | Syllabus document for a course |
| [`get_video_transcript`](#get_video_transcript) | Transcript of an embedded video, with timestamps |
| [`download_file`](#download_file) | Get one file, inline or saved to disk |
| [`download_course_files`](#download_course_files) | Download every file of a course into a folder |
| [`get_whats_new`](#get_whats_new) | What is new in one course or all of them: the file topics not saved yet, by topic id |
| [`mark_course_files_saved`](#mark_course_files_saved) | Record files the student already has, without downloading them |
| [`get_roster`](#get_roster) | Classlist for a course |
| [`get_my_groups`](#get_my_groups) | Your project and discussion groups, with members |
| [`get_available_groups`](#get_available_groups) | Groups you can still join yourself |
| [`get_classlist_emails`](#get_classlist_emails) | Emails of classmates and instructors |
| [`get_dropbox_folders`](#get_dropbox_folders) | Every dropbox (assignment) folder in a course |
| [`get_dropbox_submissions`](#get_dropbox_submissions) | Staff: every submission to a dropbox folder |
| [`get_dropbox_user_submissions`](#get_dropbox_user_submissions) | Staff: one student's or group's submissions to a folder |
| [`get_dropbox_feedback`](#get_dropbox_feedback) | Saved feedback for a dropbox folder |
| [`download_dropbox_submission_file`](#download_dropbox_submission_file) | Staff: download one file from a submission |
| [`sign_in`](#sign_in) | Start a sign-in from chat |
| [`sign_out`](#sign_out) | Cancel a pending sign-in, delete the saved session, or also end it on the school's server |
| [`get_server_info`](#get_server_info) | Version, runtime, config paths, sign-in state and request counters |

Tools are registered in `src/tools/index.ts`, and their input schemas are in `src/tools/schemas.ts`. Each tool has its own file in `src/tools/`. Code paths in this file are relative to the repository root.

## Courses and grades

### get_my_courses

- Code: `src/tools/get-my-courses.ts`.
- Arguments: `activeOnly` (boolean, optional). Omit it to use the server's configured setting, which is true unless changed (`D2L_ACTIVE_ONLY` or `config.json`). The schema has no default, so a default here would override that setting.
- Course fields are `id`, `name`, `code`, `role`, `isActive`, `canAccess` and `lastAccessed`, plus the enrollment dates below.
- `startDate` and `endDate` come from the enrollment's `Access.StartDate` and `Access.EndDate`. A date key is omitted if Brightspace omits that field. Explicit `null` and returned date strings are preserved. `activeOnly` selects courses, not which date fields are returned.
- When `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removes courses, the array is unchanged and a second content block names how many were hidden, by which settings, and their ids. Courses removed only by `activeOnly` are not counted. **Why:** the agent never sees the settings, so a hidden course read as one the student is not enrolled in (#484).
- `canAccess` is omitted if Brightspace does not provide it. With `activeOnly: true`, an explicit `false` excludes the course, but a missing value does not by itself.

### get_my_grades

- Code: `src/tools/get-my-grades.ts`.
- Arguments: `courseId` (optional). Omit it for grades in all enrolled courses.
- After any successful grade read, the response includes `gradeCoverage: "apiOnly"` and a `gradeCoverageNote`. Each course read successfully has a `gradeUrl`, including a course with an empty `grades` list. For a single course, all three fields are at the top level.
  - The tool keeps zeros and null scores as Brightspace returns them. A zero alone cannot distinguish a posted grade from a placeholder.
  - For a missing-credit check, verify the rows in the browser at `gradeUrl`. A missing row or zero does not establish that a submission was missed.
  - **Why:** Brightspace can include a zero in a category total while omitting the corresponding row from the student API (#543).
- Single course: a 403 keeps the plain error-result shape. The error text names the course's gradebook URL, so the student can open grades directly.
- An all-course response includes `courses` and `restrictedCourses`. It can also include `failedCourses` and `hiddenCourseIds`.
  - `restrictedCourses` (`[{ courseId, courseName, gradeUrl }]`) lists courses where the grade API answers 403. This is an institutional access policy, not a missing enrollment. These courses are no longer silently dropped.
  - `failedCourses` (`[{ courseId, courseName, gradeUrl }]`) lists any other per-course failure (404, 5xx, network error). It comes with a `notice`. Only failed requests add this array. The response always includes `restrictedCourses`, even when empty (#245).
  - `hiddenCourseIds: number[]` lists enrolled courses that `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed, so their grades were not read. It comes with a `notice` that names the settings and tells the agent to call again with that `courseId`, which bypasses the settings.
  - `hiddenCourseIds` is present only when those settings hid a course. Courses removed only by `activeOnly` are not counted, as in `get_my_courses`. **Why:** the agent never sees the settings, so a hidden course read as one with no grades (#486).
- `gradeUrl` is the course gradebook deep link from `gradebookUrl()` in `src/utils/deep-links.ts`.
- A row scored from a quiz (matched by the quiz list's `GradeItemId`) has `feedbackUrl` set to the quiz page (`quizUrl()`).
- When the gradebook `comments` is null, the row also has `feedbackNote`. It says feedback may still exist on the quiz's submissions page. The student API cannot read that page, and it can need a restricted viewer such as Respondus LockDown Browser.
- A null `comments` with no `feedbackNote` means no comment was returned and no quiz was linked. It never proves that published feedback is absent.
- Rows not linked to a quiz keep their gradebook source and retrieval status.
- When grades were read but the quiz list could not be read, `quizzesUnavailable: true` is set at the top level for a single course, or on the affected `courses` entry for all courses. The response includes a `notice`. Grades and gradebook links still come back. A successful quiz list, even when empty, omits the flag.
- Grade rows also carry the feedback fields in [Feedback fields](#feedback-fields).

### get_upcoming_due_dates

- Code: `src/tools/get-upcoming-due-dates.ts`.
- Arguments: `daysAhead` (1 to 90, default 7) and `courseId` (optional, one course only).
- Items come from four sources:
  - Assignments: `DueDate ?? Availability.EndDate`. An instructor may set only an end date, and the folder stops taking submissions then. `endDate` is `Availability.EndDate`. **Why:** #460.
  - Quizzes: `DueDate ?? EndDate`.
  - Discussion topics: `DueDate`, with `type: "discussion"`. A topic with no `DueDate` is an ungraded forum and is left out.
  - Calendar events: `type: "event"`. `dueDate` is the event start. `endDate` is the event end or `null` if no end is set; `location` is added when set. All-day events follow the [calendar window rules](#get_calendar_events).
- Brightspace makes a calendar event for every dated assignment, quiz and discussion. An event made from an item already in the list is dropped, so each deadline appears once. Hand-made events (exams, labs) always stay.
- The tool makes no submission, feedback or attempt requests.
- If Brightspace answers without a readable assignment deadline list, the assignments are not counted as empty. The other deadlines still come back, and a notice in `content[1]` names the unread assignment source.
- Each due date has `dueIn` ([Shared behaviour](#duein)). Each item has `url` ([Links into Brightspace](#links-into-brightspace)).
- Without `courseId`, enrolled courses that `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed are named by id in a notice in `content[1]`, which tells the agent to call again with that `courseId`, which bypasses the settings. The response stays a bare array.
  - The notice appears only when those settings hid a course. Courses removed only by `activeOnly` are not counted, as in `get_my_courses`.
  - **Why:** the agent never sees the settings, so a hidden course read as one with nothing due (#492).
- If a course's data is still loading in the background, see [Background sign-in](#background-sign-in).

### export_due_dates_calendar

- Code: `src/tools/export-due-dates-calendar.ts`, with the file format in `src/utils/ics.ts`. Since 8.0.0.
- It reads Brightspace, then writes one `.ics` file (RFC 5545) on the computer the server runs on. It changes nothing in Brightspace. `readOnlyHint` is false, `destructiveHint` is false, `idempotentHint` is true, and `openWorldHint` is true.
- Arguments:
  - `daysAhead` (1 to 365, default 30).
  - `courseId` (optional, one course only).
  - `reminderMinutesBefore` (optional, 0 to 40320). Adds a display alert before each deadline. 0 alerts at the due time. Omitted, there is no alert.
  - `downloadPath` (optional). An absolute path to a folder that exists. Without it the file goes in `~/Documents/Brightspace`, which the tool creates when it has something to write. This is the one place a tool creates a folder for the student.
    If creating it fails because the disk is full, read-only or locked, the answer gives the same [disk guidance as a failed file write](#download_file).
- Which items: assignments, quizzes and graded discussion topics, read by the same code as [`get_upcoming_due_dates`](#get_upcoming_due_dates) (`readUpcomingItems`), minus calendar events.
  - An assignment with a submission is left out. A quiz with a completed attempt is left out. Both are listed in `skippedAlreadyDone`.
  - An item whose submission list or attempts could not be read is kept, with `done: "unknown"`, and listed in `statusUnknown`. "Could not read it" is never "done". That includes a submissions entry with no submission date and no files (a wrapper whose submission list is missing), an attempts answer that is not a list, and a later page of attempts that failed. Every page of attempts is read, and neither check is answered from the cache.
  - Once a course's first quiz answers 403 for its attempts (some schools refuse students), the course's other quizzes are not asked and are kept as `unknown`.
  - A discussion topic is never left out, and no posts are read. Its `done` is `notChecked`. How many posts a topic needs is not in the data, so one post would not prove it is finished. `discussionsNotChecked` counts them.
- One `VEVENT` per item:
  - `UID` is `<type>-<courseId>-<itemId>@<school host>`. It does not change between exports, so importing a newer file updates the event instead of adding a second one. `DTSTAMP` is the export time.
  - `DTSTART` is the due time in UTC. There is no `DTEND`: a deadline has no length, and RFC 5545 requires an end to be later than the start.
  - An item Brightspace lists twice gets one event, at its earliest date.
  - `SUMMARY` is `<title> (<course name>)`. `DESCRIPTION` names the course and the link. `URL` is the Brightspace link of the item ([Links into Brightspace](#links-into-brightspace)).
  - `TRANSP:TRANSPARENT`, so a deadline does not mark the student busy.
  - Text is escaped and lines are folded at 75 octets. A title with a line break cannot start another property.
- Where it writes: the folder is judged by the same rules as every download, before anything is read from Brightspace. A protected folder is refused with error kind `destination`. See [Writing to disk](#writing-to-disk).
  - The file is `brightspace-due-dates.ics`, or `brightspace-due-dates-course-<id>.ics` with `courseId`. It is written atomically.
  - A rerun replaces the tool's own earlier file. A file with that name that the tool did not write (no `PRODID` of this server) is never overwritten: the new file is named `brightspace-due-dates(1).ics`, and later runs replace that one.
- Fields in the answer: `exported`, `complete`, `eventCount`, `path`, `folder`, `fileName`, `window`, `courseId`, `reminderMinutesBefore`, `items` (`type`, `courseId`, `courseName`, `title`, `dueDate`, `url`, `done`), `skippedAlreadyDone`, `statusUnknown`, `discussionsNotChecked`. `content[1]` is a notice with what the agent must tell the student.
- When something could not be read, the answer says so, and no partial file passes as complete:
  - `complete` is `false` when anything was not read:
    - a source of a course failed with anything but a 403 (`unreadCourses`, `[{ courseId, sources }]`);
    - a course refused (403) its assignments, quizzes and discussions, so nothing about it is known (`refusedCourseIds`). One refused source among readable ones is a tool that is switched off, and misses nothing;
    - a sign-in is still pending, while reading due dates or while checking what is done (`authPending: true`, `unavailableCourseIds`);
    - `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed courses (`hiddenCourseIds`);
    - an item has a due date that is not a date, so it is in no window (`unreadableDueDates`).
  - A partial calendar is still written, so the readable deadlines are not lost, but its file name ends in `-partial`, its calendar name in `(incomplete)`, and it holds `X-BRIGHTSPACE-COMPLETE:FALSE`. A complete export is never replaced by it.
  - With nothing to write, no file is made (RFC 5545 has no empty calendar). `exported: false` with `complete: true` means nothing unfinished is due. With `complete: false` the notice never says that, and tells the agent not to say the student has nothing due.
- **Why:** added on the maintainer's request (2026-12-09). A student imports a calendar without checking it again, so a course or source that could not be read is reported, and a partial file is named as one.

### get_calendar_events

- Code: `src/tools/get-calendar-events.ts`.
- Returns course calendar events in a window, such as exams, labs, schedule changes and hand-made deadlines.
- Events with `allDay: true` stay visible through their last calendar day in the server's local time zone. The next local midnight ends the event, even on days when the clocks change.
- Arguments:
  - `courseId` (optional). Omit it for all enrolled courses.
  - `from` and `to` (ISO 8601 with offset). They default to now and to 7 days after `from`.
  - `includeGenerated` (default `false`).
- Each event is `{ id, title, courseId, courseName, start, end?, location?, description? (markdown), url, generatedFrom? }`. In a single-course call, `courseName` is `null` if the name could not be resolved from enrollments. Events are sorted by `start`.
- `generatedFrom: { type, id }` marks an event that Brightspace made from another item. `type` is `assignment`, `quiz`, `discussion`, `module`, `topic`, and so on.
- Events with `generatedFrom` are hidden unless `includeGenerated` is true.
- The tool reads `/calendar/events/myEvents/`, the per-user feed that honours event visibility. With several courses it asks the all-courses form of that feed once per 25 courses (`orgUnitIdsCSV`), which tags each event with its course. If that request fails, comes back with no events at all, or contains a null row or an event with no course, each course is read on its own route instead, so a failure is still named per course.
  - **Why:** one request per course meant one round trip per course, queued behind the 12 requests the API client lets run at once. The all-courses feed returned the same events as the per-course feeds on a 13-course account, over 14 and 120 day windows (checked 2026-12-07). `get_upcoming_due_dates` reads its calendar events the same way.
- A course whose calendar fails does not stop the others. A second text block in `content[1]` names the failed course id, so the list is not read as complete.
- Without `courseId`, enrolled courses that `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed are named by id in a notice in `content[1]`, which tells the agent to call again with that `courseId`, which bypasses the settings. The response stays a bare array.
  - The notice appears only when those settings hid a course. Courses removed only by `activeOnly` are not counted, as in `get_my_courses`.
  - **Why:** the agent never sees the settings, so a hidden course read as one with no events (#496).

## Assignments and rubrics

### get_assignments

- Code: `src/tools/get-assignments.ts`.
- Arguments:
  - `courseId` (optional). Omit it for all enrolled courses.
  - `includeHtml` (boolean, default `false`). When `true`, adds `instructionsHtml` to assignments and quizzes and `feedbackHtml` to published instructor feedback when HTML is present, with D2L session query parameters stripped from in-content URLs. **Why:** #809.
- Due dates carry `dueIn` ([Shared behaviour](#duein)) and `url` and `urlKind` ([Links into Brightspace](#links-into-brightspace)).
- Gradebook-only items: `gradeOnly` rows are gradebook columns that match no assignment or quiz, such as a proctored exam.
- `assignmentListUnavailable` (`{ status }`) and `assignmentListNote` are added to a course when its dropbox folder list (`/dropbox/folders/`) failed with anything but a 404, or answered without a readable list. **Why:** a failed list used to read as "no assignments due" (#447).
  - `status` is the HTTP status, or `null` for a network failure or an unreadable answer.
  - The course's assignments are then missing, not absent; quizzes and gradebook rows still appear.
  - A 404 counts as a course without the Assignments tool, the same rule as the quiz list.
- Without `courseId`, a course whose inventory could not be read at all is left out of `courses` and named in `unreadCourses: [{ courseId, courseName, status }]`, with a sentence in `notice`. Both are omitted when every course answered. A course whose sign-in is still pending is reported through `authPending` instead ([Background sign-in](#background-sign-in)). **Why:** such a course used to vanish with no trace (#447).
- Without `courseId`, `hiddenCourseIds: number[]` lists enrolled courses that `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed, so their assignments were not read. It comes with a `notice` that names the settings and tells the agent to call again with that `courseId`, which bypasses the settings.
- `hiddenCourseIds` is present only when those settings hid a course. Courses removed only by `activeOnly` are not counted, as in `get_my_courses`. **Why:** the agent never sees the settings, so a hidden course read as one with nothing due (#488).

**Dropbox assignments**

- `linkAttachments: [{ name, url }]` is added when the instructor attached URL links to the folder (D2L's `LinkAttachments`). The `url` comes from `Href`. The `name` uses `LinkName`, then `Title`, then the URL when neither name is supplied. A link with no `Href` is dropped.
- The field is left out entirely, not sent as an empty array, when a folder has no link attachments.
- `feedback.score` and `feedback.feedback` are kept.
- `feedback.rubricAssessments` holds the rubric id, the overall score and comment, and the criterion outcomes when supplied.
- Public instructor feedback is converted from HTML to Markdown, with plain text as the fallback. Private comments are never returned.
- Feedback routes: `myFeedback` is not a route D2L documents. When it returns nothing and work was submitted, the tool tries two documented routes in order:
  - The `Feedback` D2L embeds in `submissions/mysubmissions/` (EntityDropbox, "Existing feedback will also be included if published").
  - `feedback/user/{id}`, for individual folders.
- Draft feedback (`IsGraded: false`) is ignored.
- When more than one `mysubmissions` entry carries released feedback, the one with the latest submission date is used.
- `feedbackSource` says which route answered: `myFeedback`, `submission` or `user`.
- Status fields and feedback links are in [Feedback fields](#feedback-fields).

**Submissions and attempts**

- `submissionStatus` is `"submitted"`, `"not_submitted"` or `"unknown"`. `submissionStatusNote` explains an unknown status, or explains why a submission confirmed by the feedback page still has no submission details.
- `submission` is the latest submission by submission date, or `null`. **Why:** Brightspace promises no order, so a resubmitted assignment could show an old attempt.
- `submissions` lists every submission, newest first, each with `submittedDate`, `files` (`name`, `size`, `fileId`), `comment` and `submittedBy` (the submitter's name, or `null` when Brightspace gives none; in a group folder it tells members apart). `submissionCount` is its length.
- `submissions: []` and `submissionCount: 0` mean Brightspace answered that there are none. Both are `null` when the list was not read, including an entry with no submission date and no files.
- `submissionHistoryUrl` is the Brightspace page of the student's submissions to the folder. It is `null` for a group folder whose group could not be identified.
- `"unknown"` covers any non-404 failure on the submission lookup (403, 5xx and so on). It also covers a `ContentMetadataOnly` quiz, whose attempts route is never called. It means Brightspace did not return the data. It does not mean nothing was submitted.
- When the submission lookup is refused for one assignment, the student's feedback page (`folder_user_view_feedback.d2l`) is read with the stored session cookie.
  - If the page lists a submission ID, the row says `"submitted"` with `submissionSource: "feedbackPage"`. `submission` stays `null`, because the page gives no file details.
  - Otherwise the status stays `"unknown"`.
- Quiz rows carry `attemptStatus` (`"known"` or `"unknown"`). `attemptStatusNote` is set only when it is `"unknown"`.
- A successful attempts request without a readable list is `"unknown"`. A readable empty list is `"known"` with zero attempts.
- On the Purdue tenant, students cannot read quiz attempt counts. `/quizzes/{id}/attempts/` answers 403. Those quizzes carry `attemptsAvailable: false` and null counts, not a fabricated zero.
- A 404 from the attempts route counts as zero attempts only for a quiz that the course's quiz list returned.
- Quizzes found without the quiz API carry no attempt data (`attemptStatus: "unknown"`). Their attempt count is never inferred as zero.

**Quiz rows: extra fields**

- If Brightspace omits a quiz's attempt allowance or gives no numeric count for a limited quiz, its allowance, remaining attempts, and warning are null. A readable attempt list still provides the used count and any score. Only an explicitly unlimited allowance is shown as unlimited.
- `availability` is `notYetOpen`, `open` or `closed`. It comes from the quiz's own start and end dates. It is omitted when the quiz has neither.
- `detailsStatus: "unavailable"` and `detailsStatusNote` mean the row was built from course-content metadata alone. Brightspace would not return the quiz's details. This happens for closed, not-yet-open or special-access quizzes. It also happens for content quizzes past the cap in [Quiz discovery](#quiz-discovery).
- `exempt: true` marks a quiz the user is exempt from.
- `quizCoverage` is `"complete"` or `"incomplete"` for each course. `quizCoverageNote` is set when it is `"incomplete"`.
  - `incomplete` means a source could not be read. This includes the content table of contents falling back to the default date-restricted view.
  - A 404 on the first quiz list page (a course without the quiz tool) counts as answered and empty. If a later page returns 404, the earlier quizzes still appear and quiz coverage is incomplete.
  - `complete` means every source answered. It does not mean every quiz is listed. A quiz absent from all three routes is invisible to this tool. An absent quiz must never be reported as missed or not taken.

#### Quiz discovery

- The tool finds a course's quizzes through three routes and merges them by quiz id:
  - The paged `/quizzes/` list. The row source is `source: "quizList"`.
  - Quiz topics in `/content/toc` that the list omits. The row source is `source: "courseContent"`.
  - Gradebook columns whose `AssociatedTool.ToolItemId` names a quiz that neither route listed. The row source is `source: "gradebook"`.
- A gradebook column is accepted as a quiz only when `GET /quizzes/{id}` answers with a `GradeItemId` equal to that column's id. A discussion or survey that shares the id is never taken for a quiz.
- **Behaviour change:** a gradebook column linked to a quiz that the list omits used to appear as a `gradeOnly` row. When that quiz is readable, it now appears as a quiz row (`type: "quiz"`, the quiz id, `source: "gradebook"`). The row has the quiz's dates and attempts.
- Gradebook-only rows now appear on tenants that send only the documented string `GradeType`. Before, only a numeric `GradeObjectTypeId` matched.
- Gradebook-only rows never appear for:
  - Hidden grade columns (`GradeObject.IsHidden`).
  - The columns of hidden assignment folders.
  - The columns of quizzes with `IsActive: false`.
- A column counts as student-scored when its string `GradeType` is `Numeric`, `PassFail`, `SelectBox` or `Text`. A numeric `GradeObjectTypeId` of 1 to 4 is still accepted as a fallback. Calculated, formula and category columns are ignored.
- A column whose quiz cannot be read stays a `gradeOnly` row. A `gradeOnly` row named like a quiz should be treated as a quiz whose details could not be read.
- At most 30 content quizzes per course have their own record or topic read. The rest are listed from the table of contents alone, with `detailsStatus: "unavailable"`. `quizCoverage` is then `incomplete`, with a note that says so.
- The table of contents is requested with `ignoreDateRestrictions=true`. D2L documents that students may use it, and it is supported from LE 1.67. D2L's default view hides every module or topic outside its date window, and a closed or not-yet-open quiz lives there.
- Only a 400, 403 or 404 on that request falls back to the plain view. A 429, a 5xx or a network failure counts the content as unread. There is no second request.
- A quiz topic is recognised by any of:
  - `ActivityType` 4.
  - `TypeIdentifier` `Quiz`.
  - A `type=quiz` quickLink.
  - A `/lms/quizzing/user/quiz_*` Url.
- The quiz id comes from `ToolItemId`, a numeric `ActivityId`, or the Url's `qi=`. If none of those give an id, the id comes from the gradebook column named by the topic's `GradeItemId`, when that column's tool agrees with the topic's `ToolId`. The topic and its column are then one quiz.
- Hidden and broken topics are skipped.
- An `IsExempt` topic (D2L: "the user is exempt from the topic") is kept, with `exempt: true`.
- A topic with no id is listed with `id: null`, its `topicId`, and a content-viewer `url`. It is not listed if a listed quiz already has the same title.
- The same id-less quiz linked from several modules (same title and link) is one row. A gradebook column with the same title is treated as that quiz, not listed again.
- Only an explicit `IsActive: false` hides a quiz. Closed quizzes stay listed.
- Gradebook probes are bounded:
  - With a known quiz tool (from a listed quiz's column, or a content quiz topic's `ToolId`), only that tool's columns are asked about, at most 20 per course.
  - With no known tool, at most 5 are asked about.
- A probe that answered 404 or 403 is not repeated for ten minutes. The rule is per signed-in client. A 401 or 5xx is never cached this way.
- If a course's data is still loading in the background, see [Background sign-in](#background-sign-in).

### get_assignment_rubric

- Code: `src/tools/get-assignment-rubric.ts`.
- Returns the full rubric table for a dropbox assignment: criteria groups, levels, points and descriptions.
- Arguments: `courseId` and `assignmentId` (the dropbox folder id that `get_assignments` returns).
- The rubric comes from the folder's embedded `Assessment.Rubrics`. If the tenant omits them there, the tool falls back to the `/rubrics?objectType=Dropbox&objectId=` listing.
- The student's own graded outcome comes from the same `myFeedback` route that `get_assignments` calls. It is never read from the per-assessment rubric route, which is unstable.
- The outcome is merged in per criterion when the tenant exposes it.
- A folder that answers 403 or 404, or has no rubric at all, returns `{ rubrics: [], note }`. It is not an error. If the fallback rubric listing fails with a server or network error, the response also sets `rubricsUnreadable: true`: the empty list does not establish that the assignment has no rubric.

### get_assignment_files

- Code: `src/tools/get-assignment-files.ts`.
- Reads the files attached to an assignment, such as the spec, rubric or starter workbook, and returns their text.
- An unreadable assignment-folder list returns an error: do not infer that the course has no attached files or that the selected assignment is missing. A successfully read empty list retains the ordinary empty or not-found result.
- Arguments:
  - `courseId` (required).
  - `folderId` (optional). Omit it to list assignments in the course that have attachments and are not marked hidden.
  - `fileId` (optional, requires `folderId`). Omit it to list files without reading them. If `fileId` is given without `folderId`, the tool returns the argument error without reading the assignment list.
  - `extractText` (default `true`). Works for PDF, DOCX, XLSX, PPTX, plain text and [Jupyter notebooks](#download_file) (`kind: "ipynb"`).
  - `maxChars` (default 12000, max 100000). The response reports whether the text was truncated.
- Assignment files currently truncate extracted text without continuation.
- Each attachment carries `downloadArgs`, including the `available` alternatives returned for an unknown `fileId`. Pass these to `download_file` to save the original handout. See [download_file](#download_file).

### get_rubrics_for_object

- Code: `src/tools/get-rubrics-for-object.ts`.
- Arguments: `courseId` and `folderId`.
- Returns the full rubric table for a dropbox folder: criteria, levels and points.
- Each rubric has `rubricId`, `name` and `criteria`. Each criterion has `criterionId`, `name`, `levels` (`levelId`, `name`, `points`, `description`), and `group` when it sits in a named criteria group.
- Reads both rubric shapes Brightspace sends: the documented one (`CriteriaGroups` with shared `Levels` and per-criterion `Cells`) and a flattened one (`Criteria` with their own `Levels`). A cell without `LevelId` is matched to the group's levels by position.
  - **Why:** only the flattened shape was read, so the documented one came back as `criteria: []` (#458).
- A rubric the folder listing names without criteria in either shape has `criteria: []` and `criteriaUnavailable: true`, plus a notice telling the agent not to call it empty and to use `get_assignment_rubric` instead.
- Read-only.
- A 404 on the folder listing returns `rubrics: []`, `folderName: null` and a note.
- Gating: see [Instructor and TA access](#instructor-and-ta-access).

## Announcements and discussions

### get_announcements

- Code: `src/tools/get-announcements.ts`.
- Arguments:
  - `courseId` (optional). Omit it for recent announcements across all courses.
  - `count` (1 to 50, default 10).
  - `offset` (default 0).
  - `modifiedSince` (optional ISO 8601 datetime). See [lastModified and modifiedSince](#lastmodified-and-modifiedsince).
  - `includeHtml` (boolean, default `false`). When `true`, adds `bodyHtml` alongside `body` for announcements that have HTML, with D2L session query parameters stripped from in-content URLs. **Why:** #809.
- Each announcement has its `attachments` listed.
- `body` is the full post as Markdown, converted from D2L's Html. Links, lists, tables, `<sup>`, `<sub>`, `<math>` and embedded-content addresses are kept. D2L's plain `Text` is used only for a text-only post.
- `pagination.truncated` means more posts remain. It never means that a body was cut.
- To page through results, read `pagination.nextOffset` and continue until it is null.
- Response shape:
  - Without `modifiedSince`, `content[0]` is the announcement array. A separate JSON text block holds `pagination`.
  - With `modifiedSince`, `pagination` is a field in the response object.
- `pagination` has `returned`, `total` (matching posts fetched, or `null` when a single-course read is still waiting for sign-in), `truncated`, `coverageComplete` and `unavailableCourseIds`. It also has `offset`, `count` and `nextOffset`.
- If a course could not be read, `coverageComplete` is false, even when `nextOffset` is null. Recover access, then restart from offset 0.
- Without `courseId`, a course whose announcements could not be read (a 403, a server error, a network error) is named in `unreadCourses: [{ courseId, courseName, status }]`, with a sentence in the notice. Both are omitted when every course answered.
  - Without `modifiedSince`, `unreadCourses` sits next to `pagination` in the JSON block, and the notice is its own text block.
  - With `modifiedSince`, both are fields of the response object.
  - A course whose sign-in is still pending is reported through `authPending` instead ([Background sign-in](#background-sign-in)).
  - **Why:** such a course was only a bare id in `pagination.unavailableCourseIds`, so an agent reported it as having nothing new (#456).
- Without `courseId`, `hiddenCourseIds: number[]` lists enrolled courses that `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed, so their announcements were not read. It sits where `unreadCourses` does, and comes with a notice that tells the agent to call again with that `courseId`, which bypasses the settings.
  - It is present only when those settings hid a course. Courses removed only by `activeOnly` are not counted, as in `get_my_courses`. Hidden courses do not affect `coverageComplete`.
  - **Why:** the agent never sees the settings, so a hidden course read as one with nothing new (#490).
- `enrollmentListIncomplete: true` means Brightspace did not return the whole course list (for example, a promised next page has no usable bookmark). The known courses still contribute their announcements, but `pagination.coverageComplete` is false. The field sits next to `pagination` in either response shape. Ask for a known course by id. The course list is cached for up to an hour, so an immediate retry may give the same answer.
- `confirmedNone: true` means Brightspace answered for everything asked and there are no announcements, and a notice says so in plain words. An empty list alone cannot tell none from could not read. It is never set when a course is unread, pending sign-in or hidden by the course settings, when a post exists but none is newer than `modifiedSince`, or after a failed read.
  - Without `modifiedSince`, `confirmedNone` sits next to `pagination` in the JSON block, and the notice is its own text block. With `modifiedSince`, both are fields of the response object. With no `courseId`, it also needs every course in the list to have answered.
  - **Why:** an empty array reads the same as a failed read, so an agent could report "nothing new" for a course it never read, or hedge about a course that really had none (PR #560).
- Offsets apply after filtering and after the global newest-first sort.
- New or edited posts can shift offsets between calls. Use the same course and filter arguments on every call. Reconcile announcement IDs when archiving.
- If a course's data is still loading in the background, see [Background sign-in](#background-sign-in).

### get_announcement_files

- Code: `src/tools/get-announcement-files.ts`.
- Reads the files attached to an announcement, such as prompts, a rubric or an updated schedule, and returns their text.
- Arguments:
  - `courseId` (required).
  - `newsId` (optional). Omit it to list every announcement in the course that has attachments.
  - `fileId` (optional, requires `newsId`). Omit it to list files without reading them.
  - `extractText` (default `true`). Works for PDF, DOCX, XLSX, PPTX, plain text and [Jupyter notebooks](#download_file) (`kind: "ipynb"`).
  - `maxChars` (default 12000, max 100000).
- Read-only.
- In discovery responses, an omitted, null or non-list attachment value is reported in `unreadAttachmentLists` (IDs and titles for announcements that can be identified), with a note. If an unread list cannot be tied to an announcement, the note still appears without naming it. Announcements with readable files are still listed; an unread list does not mean no files.
- To download an attachment, use `download_file` with `newsId` and `fileId`.

### get_discussions

- Code: `src/tools/get-discussions.ts`.
- Arguments:
  - `courseId` (required). When supplied on its own, lists forums and their topics without reading posts.
  - `forumId` (optional). Returns topics and posts for that forum. Omit it for all forums.
  - `topicId` (optional, requires `forumId`). Returns posts for that topic.
- Returns discussion forums and recent posts.
- An empty posts list in a post-first or moderated topic means no posts are visible to this account, not necessarily that nobody posted. The topic answer (or its row in a forum) carries a notice rather than `confirmedNone: true`. `posts: []` and `postCount: 0` still count only the posts returned. [Brightspace’s discussion settings](https://community.d2l.com/brightspace/kb/articles/3454-create-and-manage-discussions) explain these restrictions.
- `confirmedNone: true` and a `notice` mean Brightspace answered and there is nothing at that level: no forums in the course, no topics in the forum, or no posts in the topic (a topic whose posts were all deleted counts). It is added next to the fields the answer already has, and never when a read failed: those say `topicsUnavailable` or `postsUnavailable`, with `null` for the list.
  **Why:** an empty list could mean "none" or "could not read" (PR #560).
- Every forum and topic `description` is the description's HTML as markdown, so links keep their URLs. When the HTML is missing or has no text, it is Brightspace's plain-text form.
  **Why:** #481. Forum descriptions, and topic descriptions in the course-wide list, used only the plain-text form. It has no link targets and can be empty while the HTML holds the text.
- A 403 on discussions does not fail [search_course](#search_course). That tool skips the source and names it in `note`.

## Course content

### get_course_content

- Code: `src/tools/get-course-content.ts`.
- Arguments:
  - `courseId` (required).
  - `typeFilter`: `file`, `link`, `html`, `video` or `all`. Default `all`.
  - `moduleTitle` (optional). A case-insensitive substring match on module titles at any depth. See [moduleTitle at any depth](#moduletitle-at-any-depth).
  - `maxDepth` (1 to 10, optional). Depth 1 returns top-level modules with direct children only. It counts from the course root, also when `moduleTitle` is set, so a nested match deeper than `maxDepth` is not found.
  - `modifiedSince` (optional). See [lastModified and modifiedSince](#lastmodified-and-modifiedsince).
  - `includeHtml` (boolean, default `false`). When `true`, adds `descriptionHtml` on modules and `contentHtml` on topics when HTML is present, with D2L session query parameters stripped from in-content URLs so colors, highlights and custom styling survive. **Why:** #809.
- The response and each module the tool stops expanding at `maxDepth` or the safety limit of 12 carry `truncated: true`. A skipped module keeps `children: []` even when it contains topics. A module whose own listing returned an empty array has no truncation flag.
  - The `notice` explains that `topicCount` and `moduleCount` count only returned items. Omit `maxDepth` to expand the outline. If the safety limit still cuts it short, check Brightspace.
  - Both `typeFilter` and `modifiedSince` keep skipped modules because their contents are unknown. A title filter can exclude the skipped module, but the response still warns that deeper titles may match.
  - **Why:** A depth-limited outline hid 22 file topics behind a module that appeared empty (#542).
- Modules and topics carry `lastModified`.
- A topic's `isCompleted` is `null` when the progress request fails (including 403 or 404) or the response is not a list. The result includes a `progressUnavailable` notice. A successful empty list means no recorded completions, so each topic has `isCompleted: false`.
- A module is kept when any descendant topic matches, even if the module's own timestamp does not match. The module's `children` array shows only the topics that matched.
- A kept module that lost children to `modifiedSince` says so. `hiddenByFilter` is `[{ id, title, type, lastModified }]`, one entry per dropped direct-child topic (`type` is the topic's `topicType`, such as `file` or `link`). `hiddenModulesByFilter` is the number of dropped direct-child modules. Modules are only counted, to keep the response bounded.
  - Both fields are absent when nothing was dropped.
  - A module with nothing newer is left out when the tool checked all its children.
  - The topics inside a dropped module are listed nowhere. Only the parent's `hiddenModulesByFilter` counts it, or just `filteredOut` for a root module.
  **Why:** `lastModified` is when the instructor last edited an item, not when it became visible. A PDF uploaded weeks before release, then un-hidden, keeps its old date and no `startDate`, so no date filter can return it. An agent told a student HW12 had no problems PDF (course 1632232, 2026-11-19). The tool description and the response `notice` tell an agent never to conclude a file is absent from a `modifiedSince` result.
- A module or topic that is not available now carries `isAvailable: false`, `availabilityStatus` (`not_yet_open`, `ended`, `hidden` or `locked`), `availabilityMessage`, and `startDate` and `endDate` when known. The release window includes restrictions inherited from enclosing modules. With none of these fields, the item is available now.
- `ContentService` topics (embedded video) carry `embeddedMedia: true` and a `note`. The note says `download_file` cannot fetch them.
- Module descriptions and HTML topic bodies are Markdown, keeping `<sup>`, `<sub>` and `<math>` as inline HTML so formulas and exponents are not flattened. Embedded links are kept, with a plain-text fallback for module descriptions. **Why:** #809.
- A module that links course files from its description also carries `courseFiles`. These are the paths to pass to `download_file` as `coursePath`.
- If a module read fails and the parent supplied no children, the module has these fields:
  - `children: null`.
  - `childrenUnavailable: { status, reason }`.
  - It is kept under any `typeFilter` or `modifiedSince`.
  - The response adds a `notice`. The module never looks empty.
- A pending or expired sign-in fails the call. It does not return a partial tree.

#### moduleTitle at any depth

- Titles are matched in the tree after `typeFilter` is applied. A non-`all` type filter removes a fully read module with no remaining children before its title is tested; unreadable or truncated modules stay eligible. Each match is selected with its subtree up to the depth limit and a `path` such as `Homeworks > HW12`, before the separate `modifiedSince` filtering. A top-level match has `path` equal to its title.
- The walk does not descend into a match, so a matching module inside another match is listed once, within its parent.
- Matching needs the tree below the root modules, so the call builds the full tree (the same fetches and cache entries as a call without `moduleTitle`) and then picks matches. A `moduleTitle` call therefore costs what the full tree costs, not less.
- When nothing matches, `contentTree` is `[]` and a `notice` says no module title matched at any level, that the module is not empty or missing because of that, and to try `search_course`. If the depth limit stopped the search, the notice explains how to check deeper modules.
- A module whose contents could not be read may hold the match. The notice counts every unreadable module in the full tree that is not inside a returned match, says a match may be inside one, and says to try again. This also applies when other matches were found.
  **Why:** `moduleTitle: "HW12"` returned an empty tree although "Homeworks > HW12" existed, because only root modules were matched (course 1632232, 2026-11-19).

### search_course

- Code: `src/tools/search-course.ts`.
- Arguments:
  - `courseId` (required).
  - `query` (2 to 200 characters). For example, `midterm review slides`.
  - `limit` (default 10, max 50). Results are returned highest score first.
- Searches modules, topics, file names, announcements, and discussion forums and topics, all in one call.
- For file topics, search uses the uploaded basename from safe course-file paths. Folder names and URL query values are not searched. An extension on its own does not match.
- Forum and topic descriptions are searched in the same form `get_discussions` returns them, so words that exist only in a description's HTML are found (#481).
- It reuses the fetchers of `get_course_content`, `get_announcements` and `get_discussions`: `fetchRootContent`/`buildContentTree`, `fetchCourseNews`, and `fetchForums`/`fetchForumTopics`. Results share their cache, so the tool does not hit the API a second way.
- Scoring uses in-memory term matches. Matching is case-insensitive and tokenised on non-alphanumeric characters.
- A result that matches every query term always ranks above one that matches only some terms.
- Within the same tier, a title match ranks above a body-only match.
- The response keeps results from sources it could search. Its `note` names any failed sources and says if the module depth limit stopped the search (#542).

### get_syllabus

- Code: `src/tools/get-syllabus.ts`.
- Arguments:
  - `courseId` (required).
  - `downloadPath` (optional). An absolute path to an existing directory where the attachment is saved. See [Writing to disk](#writing-to-disk).
- Returns the syllabus document for a course.
  - `description`: the course overview as Markdown. If Brightspace supplies no HTML, the overview is returned as plain text, or `null` if there is no text.
  - `syllabusText` and `totalPages`: the text of a PDF syllabus attachment, when there is one. Otherwise `hasAttachment`. If the attachment request failed for any reason but a 404, `attachmentUnreadable` is `true` and `hasAttachment: false` is not proof there is no file.
  - `externalSyllabusSources`: syllabus links that live in an external LTI tool, as `{ title, location, url }`, with launch tokens stripped. `externalSyllabusNote` explains them. `externalSyllabusDiscovery` appears when a lookup failed or a place could not be checked (the course navbar, which no Brightspace API exposes), and says an empty result is then not proof of no syllabus.
    - An unreadable successful course LTI link response (not a list) is named in `unavailable` with `reason: "response-unreadable"`. An explicitly empty list is still a completed lookup. Other sources that were read are kept.
  - `simpleSyllabus`: present when one of those sources is a Simple Syllabus link. It is an object whose `status` is one of the following. Only `found` carries text.
    - `found`: `markdown` is the syllabus, `source` is `{ title, term, url }` (the page a person can open), and `matchConfidence` is `exact` (the library document carries this Brightspace course's id or code) or `likely` (it matched on subject, number, section and term only, so the agent should tell the student to confirm it).
    - `ambiguous`: several library documents fit and none names this course. `candidates` lists them as `{ title, term, url }`. No text is returned.
    - `no-content`: the document exists with no published text. `source` is its link.
    - `not-found`: the library has no document for this subject, number, section and term.
    - `unmatched`: the course's code and name do not name a subject, number and section.
    - `unavailable`: a request failed. `reason` is `course-info`, `search-failed`, `document-failed` or `response-too-large`, and `httpStatus` is set when the site answered.
    - Every status carries a `note`. None of the statuses besides `found` is proof the course has no syllabus.
  - `download`: set in a non-error tool result when `downloadPath` was given. It reports `success: false` if nothing was saved. A missing course overview (404) means the attachment was not checked; it is not proof that the attachment does not exist.
- The Simple Syllabus lookup (`src/utils/simple-syllabus.ts`):
  - The site comes from the Simple Syllabus link itself, so any school on Simple Syllabus works. It is used only when the link's host is `simplesyllabus.com` or a subdomain over https, because an instructor can edit that link.
  - It reads the school's public library without a sign-in: `GET /api2/doc-library-search?search=<SUBJECT number section>` for candidates, then `GET /api2/doc-full-page-get?code=<code>` for each one that fits. Nothing else leaves the machine: no course id, no name of the student, no cookies. It follows no redirects and gives up after 15 seconds per request.
  - The course's subject, number and section come from its Brightspace code (`campus.termcode.SUBJECT.number.section`, for example `wl.202710.ECE.36200.001`), with the term from its name (`Fall 2026 ECE 36200-001 LEC`). A school whose code has another shape falls back to a name written `<Season> <Year> SUBJECT number-section`.
  - A candidate must match subject, number and section, and the term when both sides give one. When several campuses teach the same section, the course's own campus code (`wl`) picks among them if one is its. The campus is never guessed otherwise.
  - A document is `exact` only when a `ca_*` property of it equals the Brightspace course id or code. Purdue's documents carry both. A single remaining candidate with no identifier is `likely`. A document that carries a different Brightspace-shaped code is never used.
  - The library refuses clients that do not look like a browser (HTTP 403 from the CDN for `curl` or an empty `User-Agent`). The server says what it is, `Mozilla/5.0 (compatible; brightspace-mcp-server; +<repository>)`, and does not claim to be Chrome.
  - **Why:** Purdue made Simple Syllabus the required syllabus for every course from Fall 2026, so `get_syllabus` answered every current course with a link and no text. The library's pages are rendered in the browser, but the document comes from a plain JSON endpoint, so no browser is needed.

### get_video_transcript

- Code: `src/tools/get-video-transcript.ts`.
- Arguments:
  - `courseId` (optional). Required with `topicId` unless `videoUrl` is given.
  - `topicId` (optional, requires `courseId`). The content topic id from `get_course_content`. Use `typeFilter: "video"` for recognizable video links, or `"all"` for embedded topics the video filter missed.
  - `videoUrl` (optional). A direct video URL, for example the `url` field that `get_course_content` returned.
  - `offset` (default 0). A character offset to resume from. Pass back `nextOffset` as `offset`.
  - `maxChars` (default 12000, max 100000).
- Returns a transcript of a video embedded in course content, with timestamps. Repeated words in separate positive-duration cue windows stay at their own timestamps; contiguous or overlapping rolling captions can still be collapsed.
- Maximum per call: `maxChars` is capped at 100000 per call. Pass back `nextOffset` as `offset` until `truncated` is false to read the whole transcript.
- Supported platforms:
  - Kaltura, for example Purdue's BoilerCast. The tool uses an anonymous widget session against the Kaltura API. No Brightspace session is needed or used for the transcript itself.
  - YouTube, through its InnerTube player endpoint, requested as a mobile client (`src/utils/transcript/youtube.ts`).
- The client identity is required. Caption URLs issued to a browser page are stamped `exp=xpe`. They need a proof-of-origin token that this server cannot mint, so they serve an empty body. The mobile clients' URLs are stamped `exp=xpo` and serve captions as they are.
- The retired `timedtext?type=list` endpoint now answers HTTP 200 with an empty body for every video. For that reason it is no longer used.
- Shorts, `/live/`, `/v/` and `youtube-nocookie.com` links all resolve.
- Auto-dubbed videos add audio tracks that share one caption list. The default audio track's own caption choice is used. There is no transcript of synthesised dub speech.
- Brightspace LTI quickLinks (a relative `/d2l/...` URL):
  - The tool requests the URL with the user's session and reads the LTI launch page (`src/utils/transcript/lti.ts`) for the video URL.
  - It takes a Kaltura KAF partner ID from the launch's `oauth_consumer_key` when the URL leaves the partner ID out.
  - It follows the `<d2l-lti-launch lti-launch-url>` element that Brightspace's quickLink page renders to the tool launch.
  - It reads an LTI 1.3 launch's `target_link_uri` on a hosted KAF host (`<partner>-<n>.kaf.kaltura.com`). That host names the partner ID. This is how Purdue's BoilerCast launches today (#281).
  - A launch that names no video returns `hasTranscript: false`. The message says the LTI link could not be resolved.
- Detected but not implemented: Panopto, YuJa, Echo360 and Vimeo. The tool names the platform and says so. It never returns an empty result for them.
- A video with no caption track returns `hasTranscript: false` with an explanation. It is not an error.
- A caption track that was listed, but then served an empty or unreadable body, is a failure. It is not reported as an absent transcript, because the captions do exist.
- Every failure has these parts:
  - The message is the first content block.
  - A second, JSON block follows. It has `videoUrl` (session parameters stripped), `platform`, `hasTranscript: false`, a `reason`, and a `recovery` sentence.
- The `reason` values are:
  - `sign_in_required`: a YouTube sign-in or bot check.
  - `access_blocked`: a caption download that YouTube refused.
  - `unavailable`.
  - `fetch_failed`.
  - A no-captions answer carries `reason: "no_captions"`.
- The tool never works around a sign-in or bot check. The recovery is for the user to open the link in their own browser and paste YouTube's "Show transcript" text.

### download_file

- Code: `src/tools/download-file.ts`.
- Read this entry for the arguments and the result. For destination rules, the manifest, file-type checks and how it is built, see [downloads.md](../internals/downloads.md).
- Arguments:
  - `courseId` (required).
  - One target. Use one of these:
    - `topicId`: a course content file.
    - `coursePath`: a file an instructor linked inside a module or page description, instead of adding it as a topic. Maximum 1024 characters.
    - `folderId` and `fileId`: a dropbox submission. Use `source` to pick another kind (below). Your own submission is found whether Brightspace lists the submissions flat or nested inside an entry; a submission with no files answers that there are no files, not an empty list.
    - `newsId` and `fileId`: an announcement attachment. `newsId` requires `fileId`.
  - `source` (optional): `submission` (the default) or `assignmentAttachment`. Do not combine `source` with `topicId` or `newsId`. Do not combine `coursePath` with `topicId`, `folderId` or `newsId`.
  - `coursePath` accepts any of these forms:
    - A path such as `Notes/Lecture 1.pdf`.
    - The `quickLink.d2l?...type=coursefile` URL that `get_course_content` returns.
    - A `/content/enforced/<course folder>/...` link, as `get_assignments` returns it.
    - The file needs a web session. A missing or expired session can start sign-in on a server that supports browser sign-in. An API token alone cannot fetch this file.
  - `downloadPath` (optional). Omit it for an inline result. Give an absolute path to an existing host directory to save the file to disk. See [Writing to disk](#writing-to-disk).
  - `customFilename` (optional, max 255 characters). Include the extension. The default is the original Brightspace filename.
- Result field `mode` is `"inline"` or `"disk"`. A disk result has the same JSON shape as before, with `mode: "disk"` added.
- Inline result:
  - PDFs and `.docx`, `.xlsx` and `.pptx` files return extracted text.
  - Excel worksheets include cell addresses and stored values. Sheet numbers follow the workbook's internal filenames. Dates may appear as Excel serial numbers. The reader uses cached formula results when available and never evaluates formulas.
  - Jupyter notebooks (`.ipynb`) return Markdown, code and raw source cells in order. The server never runs the code and omits stored outputs and metadata. If it cannot read any cells, it returns `representation: "notebook_text_extraction_failed"` and a note. The attachment tools return `text: null` and a note in that case.
  - Other text files, including JSON, return their original text.
  - `jpeg`, `png`, `gif` and `webp` images up to 3.5 MiB return an image block. A larger image that still fits the 10 MiB inline file limit returns `representation: "binary_description_only"` with a note to use `downloadPath` instead.
  - Anything else returns a short description. The description points back to disk mode.
  - It never sends an MCP `EmbeddedResource`.
  - Limits: 10MB of file and 400,000 characters of extracted text. Each limit has an explicit truncation or oversize message. Ask where to save the file and retry with an absolute `downloadPath`. If the reported size exceeds 2 GB, open it in Brightspace in a browser instead.
- Disk result: a streamed download, up to 2GB.
- A file the disk cannot take is reported as that, and nothing is saved. The answer begins "Could not save the file." and says which: the disk or its storage limit is full (`ENOSPC`, `EDQUOT`), the folder is not writable or is locked (`EACCES`, `EPERM`), it is on a read-only drive (`EROFS`), or another program is using it (`EBUSY`). It never says the connection closed.
  - The same text answers `download_dropbox_submission_file` and `export_due_dates_calendar`. With a save folder, `get_syllabus` still returns the syllabus overview and puts the save message in `download.error`.
- A content file that answers 403 or 404 is checked against the topic's metadata and the course table of contents. A confirmed restriction returns `{ success: false, available: false, reason, message, startDate, endDate }`, so the caller can say when the content opens or why it closed. An unexplained 404, and a server or network failure, keep their original errors.
- A content topic (`topicId`) saved to disk is recorded by topic id, with its absolute path, in the saved-topic ledger, wherever `downloadPath` and `customFilename` put it. [`get_whats_new`](#get_whats_new) reads it. Recording never fails the download. Inline results, and every other target (`coursePath`, dropbox, announcements), record nothing.
- Instructor handouts (`source: "assignmentAttachment"`):
  - Use `courseId`, `folderId`, `fileId` and `source: "assignmentAttachment"`.
  - `get_assignment_files` gives these arguments as `downloadArgs` on each attachment.
  - Omit `downloadPath` for inline text. Give an absolute host directory to save the original file.
  - Leaving `source` unset downloads your own submissions.
- No `readOnlyHint` annotation is set.

### download_course_files

- Code: `src/tools/download-course-files.ts`.
- Read this entry for the arguments and the result. For destination rules, the manifest, name cleaning, retries and how it is built, see [downloads.md](../internals/downloads.md).
- Downloads every File topic of a course (from `/content/toc`) into `downloadPath`. Folders are named after the course's modules. A rerun is a sync.
- By default it covers the Content area only (see the three `include` options and `everything` below). The answer ends with a line saying so and naming what it did not look at.
  - Without the options that is: the student's own submissions and instructor feedback (`get_assignments`, then `download_file` with `folderId` and `fileId`), assignment attachments (`get_assignment_files`), announcement attachments (`get_announcement_files`) and the syllabus (`get_syllabus`).
  - The tool description says the same, so an agent asked for "everything" does not stop here.
- **Runs as a task in clients that support Tasks.** Details: [Tasks](#tasks).
  - A client on MCP 2026-07-28 that lists `io.modelcontextprotocol/tasks` in the `_meta` of the call gets a task back at once (`resultType: "task"`, `status: "working"`, a `taskId`) instead of waiting for the pull.
  - It polls `tasks/get`, which shows `statusMessage` as "14 of 37 files" (counts only, no file names), and can stop the pull with `tasks/cancel`.
  - When the task is `completed`, its `result` is exactly the answer a synchronous call gives, tool errors included. A result with `isError: true` is a `completed` task, as the Tasks spec says; `failed` is kept for a JSON-RPC error.
  - Every other client, and a `dryRun` from any client, gets the answer when the pull ends, as before.
- Arguments:
  - `courseId` (required).
  - `downloadPath` (required). An absolute path to an existing directory. Ask the user where to save before calling. Never guess a directory.
  - `existing`: `skip` (default), `replace` or `keep_both`. See the rules below.
  - `moduleId` (optional). Limits the download to one module and the modules inside it. Use a module id from `get_course_content`.
  - `dryRun` (default `false`). Lists the planned files. Nothing is downloaded or created. Use it first on a large course.
  - `maxFiles` (default 300, 1 to 5000). Files already on disk do not count.
  - `maxMinutes` (default 8, 1 to 120). A wall-clock deadline. When it passes, the call stops cleanly. Call again to continue.
  - `maxTotalMB` (default 5120, 1 to 1048576). Limits the downloaded file bytes saved in the run, in MiB (1 MiB = 1,048,576 bytes), even when `Content-Length` is absent. See [byte limits](../internals/downloads.md#limits-deadlines-and-cancel).
  - `includeSubmissions` (default `false`). Also saves the student's own submitted files, a `feedback.md` per assignment and the feedback attachments Brightspace lists.
  - `includeAssignmentFiles` (default `false`). Also saves the instructor's attachments on each assignment.
  - `includeAnnouncementFiles` (default `false`). Also saves the files attached to published announcements.
  - `everything` (default `false`). Turns on the three options above. The tool description tells an agent to use it when the user asks for the whole course. The syllabus is not part of it: `get_syllabus` can say "no file" for a syllabus that lives in an external tool, so a saved copy could not be told from "none".
  - `dryRun` and the four options above also accept the text `"true"` or `"false"` (any case), for a client that cached an older tool list and sends them as text. Any other text is refused. The advertised schema stays boolean.
- With any of the three options on, the same call also runs an assignments phase and an announcements phase after the Content files. They cover the whole course even when `moduleId` is given. With all of them off, nothing about the call or its text changes.
- Limits and stops in the extra phases:
  - `maxFiles`, `maxTotalMB`, `maxMinutes`, `existing`, `dryRun` and cancel apply to the extra files together with the Content files. There is one count for the whole call.
  - If the run had already stopped, or the file cap was already reached, before a phase began, the phase does not run and reads nothing. Its block says `notRun` with the reason (`auth`, `cancelled`, `deadline`, `max_total_bytes` or `max_files`), and the text answer says it was not checked and to run it again. No count in a `notRun` block means anything.
  - Once a stop or the file cap hits, no further assignment or announcement is read. The ones not started count in `foldersNotReached` or `notReached`. The one being worked on counts in `foldersPartlySaved` or `partlySaved`, and no `feedback.md` is written for it.
  - `feedback.md` is a few kilobytes of text the sync writes itself, so it is outside the file and byte caps. It is still never written for an assignment that was not finished.
  - Extra names are planned inside the same path-length budget as Content (250 characters on Windows): folder and file names are shortened to fit, with the extension kept.
- Layout under `downloadPath`:
  - `Assignments/<assignment>/feedback.md`
  - `Assignments/<assignment>/my files/` (a group assignment uses `submission files/`, and `feedback.md` names who submitted)
  - `Assignments/<assignment>/assignment files/`
  - `Assignments/<assignment>/feedback files/`
  - `Announcements/<YYYY-MM-DD title>/`
- Existing Content is never moved. A Content module that would share the extras folder's name is saved under the next free name: `Assignments (2)`, `Assignments (3)` and so on.
  - The rule holds in every run, with or without the options and with or without `moduleId`: a folder name the extras have recorded is kept apart from Content.
  - The extras take the first free name (`Assignments`, else `Assignments (2)`, ...) judged against the names Content plans, the paths already saved, and everything already in the destination (a file, folder or link), compared without regard to case or Unicode form on every platform.
  - So a student's own `assignments` folder is never merged into. A root already recorded in the manifest is reused as it is, and nothing is moved.
  - The choice is recorded in the manifest, so it is the same on every later run, and the answer names the folder used (`assignments.folder`, `announcements.folder`).
- `feedback.md` is written even with no files and no grade yet ("not graded yet"), so a later graded run refreshes it.
  - Dates (`Due`, `Submitted`) show the local time first, the zone, and the exact instant as Brightspace sent it: `2026-10-01 21:37 (America/Indianapolis) · 2026-10-02T01:37:00.000Z`. The zone is the server's (`localTimezone` in `get_server_info`). A date that cannot be read is written as received.
  - It is generated by the sync, so in every `existing` mode it is rewritten in place when the sync wrote it, the text changed and the student has not edited it.
  - If the student edited it, `skip` and `replace` leave it alone and count it in `assignments.feedbackEditedNotRefreshed`.
  - `keep_both` writes the new text to `feedback (2).md` instead, records that copy as the tracked file, and refreshes that same copy on later runs. If the tracked copy is edited too, it is left alone and counted in `feedbackEditedNotRefreshed`. There is never a third copy.
  - A tracked `feedback.md` (or copy) that the student deleted is written again at the tracked path. An untracked file elsewhere never takes its place.
  - A `feedback.md` with no manifest record is the student's own and is skipped.
  - Brightspace's comments sit in a blockquote and are data. Everything remote in the file (comments, rubric cells, names, dates, reasons) is written so a viewer shows it as text: no link, image, heading, list or raw HTML can come out of it, and a web address (`http://`, `www.`) or email address is not clickable. Plain text such as decimals and file names is left as written.
  - The file is capped at 200 rubric rows per rubric and 300 kB. Over the cap only the long free text is cut, with a note; the status lines and the file sections are always written.
- `existing` rules:
  - `skip`: leave a file alone. Running the tool again only fetches what is new. It never overwrites the user's annotated copies.
  - `replace`: download again over the old copy.
  - `keep_both`: save the new copy as `name (1).ext` beside the old one, unless a copy of the same size is already there.
- A file that is present but not recorded in the manifest is the user's own and is skipped. So is a file that was edited since the sync, or whose manifest entry has no recorded size or mtime. Under `keep_both`, a copy is saved beside such a file, never over it.
- Limits and stops: files that are over the limits are reported as not attempted (`notAttempted` in the result). Call again to continue.
- A cancel from the client stops the run the same way.
- A client that sent a progress token gets a `notifications/progress` message for each file.
- A second call into the same folder while one is running is refused.
- A lost session (401) stops the run with sign-in guidance. The rest count as not attempted. When sign-in blocks the file list itself, the answer gives no file count, including for a dry run.
- Locked or unreleased topics count as `unavailable`, not as failures.
- Text result: the answer counts downloaded, already on disk, failed and not attempted. It also says what was not a file (links, embedded media, broken, other).
- If the Content file list cannot be read in full, the download and preview say so. They report what could be read without implying that no other files exist.
- Extra result blocks, set only when the matching option was on. Their files also appear in `downloaded`, `failed` and `planned` with their `Assignments/...` and `Announcements/...` paths. `included` says which phases ran.
  - `assignments`: `folder`, `notRun`, `foldersListed`, `folders`, `foldersUnusable`, `hiddenFoldersSkipped`, `groupFolders`, `foldersNotReached`, `foldersPartlySaved`, `submissionFilesDownloaded`, `assignmentFilesDownloaded`, `feedbackFilesDownloaded`, `feedbackWritten`, `feedbackRefreshed`, `feedbackUnchanged`, `feedbackEditedNotRefreshed`, `notSubmitted`, `listUnreadable` and `unknown`.
  - `assignments.unknown` is a list of `{ folderId, name, what, reason }`, where `what` is `submissions`, `feedback`, `feedbackFiles` or `attachments`.
    - Every listed, visible assignment is counted once: `folders + foldersPartlySaved + foldersNotReached + foldersUnusable = foldersListed`. A folder is finished (`folders`) when everything Brightspace listed for it was saved or already there and its `feedback.md` was written or kept. A size-limit stop on a folder's last file leaves it finished.
  - `announcements`: `folder`, `notRun`, `listed`, `read`, `unusable`, `withFiles`, `filesDownloaded`, `notReached`, `partlySaved`
  - `announcements` also has `unknown` (`{ newsId, title, reason }`) and `listUnreadable`.
    - `read + notReached + unusable = listed` (published announcements).
  - "Could not read it" is never "none". A failed list is `listUnreadable`. A refused `mysubmissions` or feedback read, a failed fallback feedback route (anything but a 404) and a group assignment's feedback are `unknown` entries, and `feedback.md` says "unknown (reason)".
  - A field that Brightspace's answer should carry but did not (a submission's `Files`, a folder's or announcement's `Attachments`, a feedback record's `Files`) is `unknown` with the reason "Brightspace's answer had no file list". Only a present, empty list means none. A submission, folder or announcement with no usable id is an `unknown` entry too.
  - Only a 404 or a known ungraded state is `notSubmitted` or "not graded yet". The text answer says the course is not fully saved whenever anything is unknown.
  - A file whose download failed is in `failed`, by path. `unknown` with `what: "feedbackFiles"` is only for a feedback attachment list that could not be read. `feedback.md` says how many listed files could not be saved, per kind.
  - Feedback attachments are read from the feedback record's `Files`, only for released feedback, and fetched from the documented route. That route is not confirmed on a live school, so any trouble there is `unknown`.
- With an option on, the closing scope line says what the run covered and lists only what it still did not look at. `get_whats_new`, `mark_course_files_saved` and the saved-topics ledger stay Content-only.
- A 0-byte file is counted as `emptyOnBrightspace`, not as a failure.
- No `readOnlyHint` annotation is set. The tool writes files.
- A real run (not `dryRun`) that saved files, or whose folder already has a manifest for the course, remembers the folder when it ends, so `get_whats_new` reads its manifest.

### get_whats_new

- Code: `src/tools/get-whats-new.ts`. How the saved state is kept: [downloads.md](../internals/downloads.md#what-is-already-saved).
- Use it for "what's new", "what did the instructor release", "what am I missing" and "pull from Brightspace". It was called `get_unsaved_course_files` before 8.0.0; the answer's field names (`unsaved`, `unsavedNote`) did not change.
  - With `courseId` left out it checks every active course in one call.
  - It only lists. The description opens by saying it downloads nothing and that the files are pulled with `download_file`, using each topic's `downloadArgs`.
  - It compares by topic id, not by date, so it finds a file the instructor uploaded weeks before releasing it. `get_course_content`'s `modifiedSince` cannot: releasing a topic does not change its `lastModified`.
- Arguments:
  - `courseId` (optional since 8.4.0). Leave it out to check every active course and get the [all-courses answer](#get_whats_new-across-all-courses) below. A `courseId` reads that one course, even one the course settings hide or that is inactive.
  - `moduleId` (optional). Only that module and the modules inside it. It needs `courseId`; without one the call is an `invalidInput` error and nothing is read.
  - `syncFolder` (optional). With no `courseId`, it is read for every course checked. An absolute local path (a network or device path is refused) to a folder a sync ran into that the server has not synced into itself (for example before this version). The tool reads `<folder>/.brightspace-sync.json` and checks local file metadata for this call only. Pass the folder on every call. It must exist, or the call is an `invalidInput` error. No file contents are ever returned.
- It reads `/content/toc` fresh (never cached), the same table `download_course_files` plans from. It is read-only and writes nothing.
- A regular file at its saved path counts as saved, even if edited. A file renamed in the same folder also counts when its [file identity or earlier sync record](../internals/downloads.md#what-is-already-saved) identifies it. The tool checks metadata without reading file contents or changing the sync manifest.
  - **Why:** A local rename could make a file appear deleted (#541). A copy moved to another folder can still appear missing. If the student confirms its new path, record it with `mark_course_files_saved`.
- Result fields:
  - `complete`: `false` when anything below could not be read or checked. Never read an empty `unsaved` as "nothing new" unless it is `true`.
  - `fileTopicCount`, `savedCount`. `savedCount` includes topics marked saved.
  - `markedSavedCount`: of `savedCount`, the topics the student marked saved with [`mark_course_files_saved`](#mark_course_files_saved), with or without a path. Without a path the server never checked a file for them; with one it still checks the file. A notice says so.
  - `markedTopicIds`: those topics' ids, at most 500 (`markedTopicIdsTruncated: true` when there are more).
  - `unsavedNote`: one sentence on what `unsaved` means: the server has no record of saving the topic. A file the student already has from before this version, or saved another way (browser, manual copy), appears there too, so ask before downloading everything again. A listed topic may not be open yet; `download_file` says why when it can.
  - `notCovered`: a list of `{ what, tool }` for what this tool does not check, because it reads the Content area only (submissions and feedback, assignment and announcement attachments, the syllabus). An empty `unsaved` never means the whole course is saved. `unsavedNote` and the tool description say so too.
  - `unsaved`: file topics with no record. Each has `topicId`, `fileName`, `title`, `modulePath` and `downloadArgs` (`courseId`, `topicId`) for `download_file`, plus `lastModified` when the table of contents gives it. `savedFileMissing` and `couldNotCheck` entries carry `title` and `lastModified` too.
  - `savedFileMissing` lists files missing from `savedTo` with no matching rename found. Check for moves or renames before downloading again.
  - `couldNotCheck` lists saved files whose folders are unavailable, whose possible renames are uncertain, or whose checks failed or exceeded the search limit. These entries count as neither saved nor missing.
  - `stateUnreadable`: something that records saves could not be read. Each has `source` (`ledger`, `manifest` or `syncFolder`), `where` and `reason`. The `unsaved` topics may then already be saved.
    - A damaged or newer-version ledger, a manifest that is not valid JSON or has no `courses` object, or a remembered sync folder that is not found.
    - A saved topic record is malformed, in the ledger or a manifest, for a topic that is still in the course. Other valid records still count.
    - Saving or marking that topic clears the warning. Until then the malformed record is kept.
    - A ledger that was damaged and set aside appears here with `lostRecords: true`. It stays until the student deletes the `saved-topics.json.corrupt-<time>` file in `~/.brightspace-mcp/`. Earlier saves are unknown until then.
  - `tocTruncated`: the table of contents was cut off at the sync's limits.
  - `nonFileCounts`: `link`, `media`, `broken` and `other` topics, which are not files. There is no `unavailable` count here (the tool does not read release state).
  - `tableOfContents`: what the table held, so the counters can be checked.
    - `topics`: every topic it lists. `topics` equals `fileTopicCount` plus the four `nonFileCounts`.
    - `modules`: the modules it lists.
    - `unreadEntries`: entries that were not objects, a list that was not a list, or a response with no recognizable table of contents. They are in no counter, so `complete` is `false` when this is above 0.
    - `topicTypes`: topics by Brightspace's `TypeIdentifier` (the kind of item, such as `File` or `Link`) and its numeric `TopicType`. The key is `File/1` when the table gives both, `File` when it gives only the identifier, and `unknown` (or `unknown/5`) when it gives no identifier. A value that is not a string or number counts as missing. The names come from the course, so each part is cut to plain characters and a short length, and past 50 distinct keys the rest count under `other`.
    - `note`: for the whole table, if `get_course_content` shows more topics than `topics`, Brightspace's table of contents does not include them. With `moduleId`, it says the counts are for that module only.
  - `notice`: what to tell the user when any of the above is set.
- A course tree that cannot be read is an error answer (with sign-in guidance when that is the cause), never an empty list. An unknown `moduleId` is `invalidInput`.
- `readOnlyHint` is set.
- A file saved by hand, in a browser, or by a sync before the server kept the folder, shows as unsaved. So does a file `download_course_files` skipped under `existing: skip` because it was already on disk with no manifest entry (the sync does not claim it). Pass `syncFolder` for an older sync, or download the topic once.

#### get_whats_new across all courses

With no `courseId`, the courses are the same ones `get_upcoming_due_dates` and `get_calendar_events` read: the active enrollments, narrowed by `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` and `D2L_EXCLUDE_COURSES`. Up to four courses are read at a time. The answer is a new shape, so a caller that always sends `courseId` sees no change.

- **Why a new shape and not a new tool:** `courseId` was required, so a call without one used to fail. Making it optional changes nothing for anyone who passes it. A separate tool would have duplicated the arguments and left agents choosing between two names for "what's new".
- `allCourses: true`, `complete`, `courseCount` (courses read), `unsavedTotal` (topics in every `unsaved` list).
- `courses`: one entry per course read, in enrollment order. Each has the per-course fields above (`courseId`, `complete`, `fileTopicCount`, `savedCount`, `unsaved`, `savedFileMissing`, `couldNotCheck`, `stateUnreadable`, `nonFileCounts`, `tableOfContents` and the rest) plus `courseName` and its own `notice`. `unsavedNote`, `notCovered` and the table-of-contents note are the same for every course, so they are given once at the top (`tableOfContentsNote`), not repeated.
- A course repeated on a later page is read and counted only once, even if the list is complete.
- `unreadCourses`: `{ courseId, courseName, reason, status? }` for every course that could not be read (a refused or failed table of contents, or a sign-in still in progress). Once one course needs a sign-in, the courses not asked yet are listed here too, so one call never starts several sign-ins. Such a course is never in `courses` with an empty `unsaved`. `complete` is `false` while there is one, and the `notice` says not to report those courses as having nothing new.
- A course that was read only in part has `complete: false` in its entry, which also makes the top-level `complete` `false`.
- `hiddenByCourseSettings`: `{ settings, ids }`, present when the course settings removed enrolled courses. They were not checked; the `notice` says to call again with their `courseId`.
- `enrollmentListIncomplete: true`, with `complete: false`, means more courses may exist: Brightspace omitted an enrollment page's list, promised another page without a usable new bookmark, or the page limit was reached. Known courses are still listed once, and zero courses here is not proof that the student has none.
  - The list is cached for up to an hour, so check a missing course by its id, or ask again later.
- The answer has no size limit: 13 courses with 540 unsaved files came to 149 KB. If an app cuts it off, call once per course instead; the description says so.
- If the course list itself cannot be read, the call is an error answer, as for one course.
- With no courses left to check, `courses` is empty and the `notice` says nothing was read.

### mark_course_files_saved

- Code: `src/tools/mark-course-files-saved.ts`. Ledger format and rules: [downloads.md](../internals/downloads.md#what-is-already-saved).
- The description opens by saying it does not pull or download anything and that `download_file` does.
- Use it when the student already has files that `get_whats_new` lists as unsaved (saved before this version, in a browser, or by hand), so they stop being listed without a download.
- **It writes, but only the server's own record** (`saved-topics.json`). It never writes, moves or deletes a course file, and takes no download folder. So it is not read-only (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`).
- Arguments (`courseId` required, then exactly one of these; naming none, or more than one, is an `invalidInput` error and writes nothing):
  - `topics`: a list of `{ topicId, path? }`, 1 to 1000.
    - `path` is the absolute path of the student's own copy. It must name an existing regular file. Give the original path if the file or a parent folder is a symbolic link.
    - A network or device path (starting with `\\` or `//`, including `\\?\` and `\\.\`) is refused without being opened, so a prompt-injected request cannot make Windows contact another host. This is a string test, the same on every platform. A mapped drive letter (`Z:\`) is allowed: a string cannot tell it from a local drive.
    - Without `path`, the topic is marked saved with no file behind it.
  - `allUnsaved: true`: marks every topic that is unsaved right now. Never a default, and the agent must ask the student first. It is refused, with nothing marked, when the saved records or the table of contents could not be read in full, because "unsaved" is then unknown.
  - `unmarkTopicIds`: forgets the ledger's record for these topics, whoever made it. It never deletes a file. A topic saved by `download_course_files` or `sync` lives in that folder's manifest and is not affected.
- Each item is checked against the course's current table of contents. A topic that is not a file topic, or is not in the course, or has a bad `path`, is refused with a `reason` in `refused`, and the other items still go through.
- A record that has a path is kept, and listed in `alreadyRecorded` with its `path`, when the mark has no path, or when `download_file` made the record and its file is still there. A record whose file is gone can be replaced by a mark with a path; a known `lastModified` is kept.
- A call that records nothing (every item refused, or `unmarkTopicIds` finds nothing recorded) does not take the lock or write the ledger, and never moves a damaged ledger aside. The refusals are returned as they are, not as "Marking failed".
- The table is read once for both the file ids and the other ids. If it was cut off or had unreadable entries, a refusal for an id not found says so (`not found in the part of the table of contents that was read`), and the response has `tocTruncated` or `tocUnreadEntries` and a `notice`. `allUnsaved` is refused in those cases.
- Result: `marked` (`topicId`, and `path` when given), `refused`, `alreadyRecorded`. Undo returns `unmarked` (ids), `unmarkedRecords` (per topic: `was` is `mark` or `download`, plus the `path` when there was one) and `notRecorded`.
- **A failed write is reported.** If the ledger cannot be read or written, or another process holds its lock past the wait, the answer is an error that begins "Marking failed, nothing was recorded". Unlike the bookkeeping after a download, the record is the whole point here.
- Later, a marked topic with a `path` behaves like any recorded save (`savedFileMissing` or `couldNotCheck` if the file goes). A marked topic without one counts as saved and is shown in `markedSavedCount`.

## People and groups

### get_roster

- Code: `src/tools/get-roster.ts`.
- Arguments:
  - `courseId` (required).
  - `includeStudents` (default `false`). The default returns instructors and TAs only.
  - `searchTerm` (optional, max 200 characters). Filters by name.
  - `limit` (default 100, max 1000).
- Default staff-only view (`includeStudents=false`): the tool first tries Purdue's own instructor and TA role IDs.
- If that returns nobody, the tool falls back. It matches `ClasslistRoleDisplayName` case-insensitively against instructor, professor, lecturer, teaching assistant, coordinator, grader, or TA. The response's `roleFilter` field reports that the fallback was used. 
- The response reports the total and whether the result was truncated.
- A successful but incomplete roster response has `unreadRoster: true` and a notice that the total counts only confirmed users. An explicitly empty list stays a confirmed empty result. In the staff view, `unavailable` names missing roles unless a readable fallback finishes its list. The answer is cached for up to an hour, so the notice suggests a retry only for a role whose request failed.
- If a course's data is still loading in the background, see [Background sign-in](#background-sign-in).

### get_my_groups

- Code: `src/tools/get-my-groups.ts`.
- Argument: `courseId` (required).
- Returns the current user's project and discussion groups in a course. Each group's `members` lists `{ userId, name }`, where a name not resolved from the classlist is `null`. An optional `memberNames` list from the group's member page is not paired with user IDs; do not match the lists by position.
- An empty `groups` is only "in no group" when neither of these fields is present:
  - `groupsUnavailable: { status }`: the course's group list answered 403 or 404, so membership is unknown.
  - `unreadCategories`: names of group categories whose groups answered 403 or 404, or category IDs as strings when a name is missing. Any group the user has there is not listed.
  - **Why:** an empty list read as "you're in no group" when the server never read the groups (#442, 2026-11-13).
- The group membership lookup is cached. [Links into Brightspace](#links-into-brightspace) uses the same lookup.

### get_available_groups

- Code: `src/tools/get-available-groups.ts`.
- Arguments:
  - `courseId` (optional). Omit it to check courses that started in the last 12 months.
  - `includeOlder` (default `false`). Without `courseId`, also checks older and undated courses. Schools that never close a course keep years of finished courses whose sign-ups still look open.
- Returns groups the current user can still join themselves, with spots left and when sign-up closes.
- `unreadCategories`: names of open sign-up categories whose groups answered 403 or 404, so any open groups there are not listed. `note` names each one with its course and the reason (refused, 403, or not found, 404), and tells the agent not to report it as full or closed.
  **Why:** a bare `unreadCategories` list read like a sign-up with nothing open (#433).
- Without `courseId`, `hiddenCourseIds: number[]` lists enrolled courses that `D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` removed, so their groups were not checked. `note` names the settings and tells the agent to call again with that `courseId`, which bypasses the settings.
  - `hiddenCourseIds` is present only when those settings hid a course. Courses removed only by `activeOnly` are not counted, as in `get_my_courses`. Courses skipped for being older than 12 months are counted separately in `note`.
  - **Why:** the agent never sees the settings, so a hidden course read as one with no open sign-ups (#499).
- When an all-courses read fails for a course with anything but a 403 or 404, the note names it. A course still waiting on sign-in is in `unavailableCourseIds`. In both cases the answer does not say that no sign-ups are open.
- If a course is still loading in the background, the response sets `authPending: true` and `unavailableCourseIds`. See [Background sign-in](#background-sign-in).

### get_classlist_emails

- Code: `src/tools/get-classlist-emails.ts`.
- Argument: `courseId` (required).
- Returns the email addresses Brightspace makes visible to you for classmates and instructors. Entries without a visible email are omitted from the array; when any are omitted, a separate text notice reports their count. An empty array with this notice is not proof the classlist is empty. When Brightspace did not send the whole class list, the same block says that people may be missing.
- Read-only.

## Dropbox (instructors and TAs)

These tools are read-only views of a course's dropbox folders. Most of them are staff-only. See [Instructor and TA access](#instructor-and-ta-access).

### get_dropbox_folders

- Code: `src/tools/get-dropbox-folders.ts`.
- Argument: `courseId` (required).
- Returns every dropbox (assignment) folder in a course, with its due dates, submission type, visibility, and whether rubrics are attached. `submissionType` is `file`, `text`, `on_paper` or `observed_in_person`; a missing or unrecognised type is returned as `unknown`, not inferred from the other fields.
- Use it to find the `folderId` values that the other dropbox tools need.
- A 404 returns `folders: []` with the note "No dropbox folders found for this course."
- Both this tool and `get_rubrics_for_object` accept a flat list or an `Objects` array. A successful response without a readable list is an error, not a finding that folders are absent.
- Students can read this list, so the tool is not gated to staff. A 403 is a `permission` error that names the likely causes: the student is not enrolled in that course, or the course hides its Assignments tool from their role. See [Instructor and TA access](#instructor-and-ta-access).

### get_dropbox_submissions

- Code: `src/tools/get-dropbox-submissions.ts`.
- Arguments:
  - `courseId` (required).
  - `folderId` (required).
  - `activeOnly` (default `false`). When true, skips submissions that already have feedback published with a score.
  - `ignoreFeedback` (default `false`). When true, omits the feedback status from each entry, to make the response smaller.
  - `limit` (default 100, max 1000).
- Returns every student's or group's submission to a folder. Each entry has the submitter, the submitted date, the late status, the files, and the feedback or grading status. `files` lists `{ fileId, name, size }` metadata, not file contents, and is empty if no files are listed for that submission. To download a file, pass the entry's `submissionId` and the file's `fileId` to [`download_dropbox_submission_file`](#download_dropbox_submission_file).
- The response reports the true total and whether the result was truncated.
- Feedback is fetched only for the returned slice.
- Staff-only.

### get_dropbox_user_submissions

- Code: `src/tools/get-dropbox-user-submissions.ts`.
- Arguments:
  - `courseId` (required).
  - `folderId` (required).
  - `userId` (required). A Brightspace user ID, or a group ID for a group folder.
  - `ignoreFeedback` (default `false`). When true, omits the feedback status from the response.
- Returns every submission made by one student or group in a dropbox folder.
- `submissionsUnavailable: true` with a note means the submissions could not be confirmed, so the empty list is not "nothing submitted". It is set when Brightspace answers `404` or sends no readable list. After a `404` the user may not have submitted, the lookup may be unavailable for the role or tenant, or the user or folder may not exist. Do not discard other confirmation that the user submitted; for the caller's own work, check `get_assignments` or Brightspace. No feedback is fetched.
- Staff-only.

### get_dropbox_feedback

- Code: `src/tools/get-dropbox-feedback.ts`.
- Arguments:
  - `courseId` (required).
  - `folderId` (required).
  - `entityType` (optional): `user` or `group`. It says whether `entityId` is a user or a group.
  - `entityId` (optional). The user or group whose feedback to read.
- Omit both `entityType` and `entityId` to read your own feedback.
- Returns the saved feedback for a folder: the score, the graded state, the feedback text, and the rubric assessment.
- Rubric criterion comments keep their plain text when present. If only HTML is present, the tool returns those comments as Markdown. The criteria and the total are also read from the `CriteriaOutcome` and `OverallScore` or `OverallOutcome` that other Brightspace servers send.
- Own feedback comes from `feedback/user/{whoami id}`. D2L documents it as visible to the learner once it is released.
- A 403 on your own read returns an error. Its text says Brightspace refused the read. It says the feedback has not been released yet, or that this course does not expose it through the API. It asks you to check the assignment in Brightspace.
- A 404 on your own read returns `feedback: null`. The note says the submission has not been graded yet, or its feedback has not been released.
- Reading another user's or a group's feedback is staff-only. A 403 there returns the instructor and TA error. A 404 returns `feedback: null` with the note "No feedback found. This submission has not been graded yet."
- Read-only. No tool in this server posts a grade or feedback back to Brightspace.

### download_dropbox_submission_file

- Code: `src/tools/download-dropbox-submission-file.ts`.
- Arguments:
  - `courseId` (required).
  - `folderId` (required).
  - `submissionId` (required). From `get_dropbox_submissions` or `get_dropbox_user_submissions`.
  - `fileId` (required). A file ID within that submission.
  - `downloadPath` (required). An absolute path to an existing directory. See [Writing to disk](#writing-to-disk).
  - `customFilename` (optional, max 255 characters). The default is the original submission filename.
- Always saves to disk.
- It streams through `secureStreamDownload` (`src/utils/download-helpers.ts`).
- The 2GB cap is `DISK_MAX_FILE_SIZE` (`src/utils/file-validator.ts`). The cap is checked against three values: the listed size, the `Content-Length`, and the bytes actually received. When the header exceeds the cap, the server attempts to cancel the response body and does not call the file writer.
- Staff-only.

## Account and sign-in

### sign_in

- Code: `src/tools/sign-in.ts`.
- Argument: `visible` (boolean, optional). Opens a browser window so the user can sign in by hand.
- Behaviour, by case:
  - If the saved session is still valid, the call does nothing. After a new sign-in, it checks that the session can be read before reporting success.
  - If no password is saved, a visible browser window opens. A headless run has nothing to type, so it would only time out.
  - Otherwise, a background sign-in runs. The response reports the MFA number that the user must approve.
  - It runs even during the 5-minute pause after a missed prompt, which refuses other tools. If a prompt is already waiting, it joins that one and sends no other.
  - The call that first meets the number answers with it at once, whatever the client can show.
  - If the client declared MCP elicitation, a later call made while that number is still pending also shows it in a prompt in the chat and waits for the approval, until 55 seconds after the call began (and not at all if less than 10 seconds of that are left). Declining the prompt, an error, or a client without elicitation gives the response above. This applies to every tool whose call has to sign in, not only `sign_in`. See [the internals](../internals/sign-in.md#how-long-a-call-waits).
- When to pass `visible`:
  - Omit it. A window then opens by itself only when no password is saved on this computer.
  - Pass `true` only when the user asks for a window, or when an error says a step needs the user's own hands (an unsupported sign-in, or no saved password).
  - Do not pass `true` after a "could not be reached", stuck or timeout failure. Call `sign_in` again. The saved password is typed in the background, and a window adds nothing.
  - Pass `false` to insist on a background sign-in.
- Every answer says whether to call again. A held prompt and an unapproved number need waiting. After a `cooldown` answer, call `sign_in` again only when the user asks to sign in or is ready to approve.
- For how the sign-in works, see [sign-in.md](../internals/sign-in.md). For the user's guide, see [sign-in.md](../sign-in.md).

### sign_out

- Code: `src/tools/sign-out.ts`.
- Arguments: `scope` (`"this_computer"` or `"everywhere"`, optional). The description tells the agent to ask the user "Sign out of Brightspace on this computer only, or everywhere?" and always pass the answer.
- No `scope`, or `"this_computer"`: the result is plain text, the same as before `scope` existed.
- Cancels a sign-in that is still waiting for MFA approval on this computer.
  - This does not get a new prompt sooner. Microsoft sends the account no other until the one already sent expires, up to 5 minutes after it was sent.
- Deletes this computer's saved Brightspace session for the configured account. This is the in-chat `auth --logout`.
- Clears this server's response cache and the in-memory token.
- `"everywhere"` also ends the saved session on the school's Brightspace server and gives a Microsoft link for other devices. The result is plain text plus `structuredContent`:
  - `scope`: `"everywhere"`.
  - `removedFiles`: the session files deleted on this computer.
  - `brightspaceServerSignOut`: `"ended"`, `"not_confirmed"` or `"no_session"`. `"ended"` means Brightspace answered as signed out afterwards.
  - `brightspaceServerSignOutDetail`: why the server sign-out is not confirmed. Present only with `"not_confirmed"`.
  - `microsoftSignOutUrl`: `https://mysignins.microsoft.com/security-info`.
  - `"not_confirmed"` is not `isError`, because the local sign-out finished.
- No scope deletes the saved password or the authenticator key.
- How the server step works, and what about it is unverified: [Signing out everywhere](../internals/sign-in.md#signing-out-everywhere).
- Call it only when the user explicitly asks to sign out or log out of Brightspace.
  - Never call it on its own to fix an error, to get a new prompt, or as part of another answer.
- Annotated `destructiveHint: true` and `readOnlyHint: false`, so clients ask first.

### get_server_info

- Code: `src/tools/get-server-info.ts`.
- No arguments.
- Makes no network call and returns no secrets.
- Fields:
  - The running version, the Node runtime, and the platform.
  - The config and session paths, the configured school URL, and whether a credential is stored.
  - `localTimezone` and `utcOffsetMinutes`, from the server's local timezone.
  - `signedInAs` (`uniqueName` and `displayName`), once known.
  - `microsoftSession`, once a browser sign-in has been saved. It says what Microsoft remembered. It is omitted when there is no saved state.
  - `requests`, the API client counters described below.
- `requests` is `D2LApiClient.stats()`:
  - `statusClasses`: counts for `2xx`, `401`, `403`, `404`, `429` and `5xx`. `other` counts anything outside that list.
  - `networkErrors`.
  - `cacheHits` and `cacheMisses`.
  - `coalescedJoins`.
  - `tokenRefreshes`.
- The counters are a snapshot of this process only. They reset on restart. The field is additive to the existing fields. It never carries a URL, username or token.
- `coalescedJoins` comes from request coalescing in `D2LApiClient.get()`. A GET that is already in flight for the same unresolved path is joined, instead of sending a second fetch. This matters because Claude Desktop fans out tool calls in parallel, and the tools fan out per course.
- A TTL'd call that joins an in-flight request for the same path counts as both a cache miss and a coalesced join. The two counters overlap. They do not split the calls between them.

## Shared behaviour

### dueIn

- Applies to: `get_assignments`, `get_upcoming_due_dates`.
- Every `dueDate` or `DueDate` field in these tools has an additive `dueIn` string next to it.
- `dueIn` is a relative text, such as "in 3 days", "yesterday" or "in 2 hours". It is computed with `Intl.RelativeTimeFormat` (`src/utils/due-in.ts`). A caller never has to do date arithmetic on the raw ISO timestamp.
- `dueIn` is `null` where the due date is `null` (for example, a `gradeOnly` row), or where the date cannot be parsed.
- The `dueDate` and `DueDate` values are never changed.

### Background sign-in

- Applies to: `get_assignments`, `get_my_grades`, `get_upcoming_due_dates`, `get_calendar_events`, `get_announcements`, `get_roster`, and `get_available_groups`.
- While a sign-in is still in progress in the background, these tools report it. They do not return an empty or partial result that looks like a real measurement.
- The tools never change a response's documented shape to report it.
- Tools that already answer with an object (`get_my_grades`, `get_roster`, and `get_announcements` with `modifiedSince`) add these fields to the JSON:
  - `authPending: true`.
  - A `notice` string.
  - For tools that combine courses, `unavailableCourseIds`.
- Tools that normally answer with a bare array (`get_upcoming_due_dates`, `get_calendar_events`, and `get_announcements` without `modifiedSince`) keep returning the same array. It holds the courses that did answer, as `content[0]`.
  - The notice names the unavailable course ids. It is added as a second text block in `content[1]`. The shape of `content[0]` does not change.
- `get_roster`'s non-`includeStudents` view keeps whichever instructor or TA route did answer. It does not discard that route just because the other is still pending.
- `get_available_groups` sets `authPending: true` and `unavailableCourseIds` when a course is pending.

### lastModified and modifiedSince

- Applies to: `get_course_content`, `get_announcements`.
- Topics and modules in `get_course_content`, and items in `get_announcements`, carry a `lastModified` field. It is D2L's `LastModifiedDate`, or `null` when the tenant did not send one.
- Both tools accept an optional `modifiedSince`. It is an ISO 8601 datetime, for example `2026-01-15T00:00:00Z`. Only items at or after that timestamp are returned. This is useful for "what is new since I last checked".
- A malformed value is a validation error that names the expected format. It is never a silently empty result.
- An item with no `lastModified` is always included, not excluded. Dropping it silently would look the same as data loss. The server treats a null due date the same way everywhere else.
- Passing `modifiedSince` adds `modifiedSince`, `returned` and `filteredOut` to the response. A caller can then tell "nothing changed" apart from "the filter was wrong".
- Omitting `modifiedSince` leaves the response shape unchanged. For `get_announcements`, that means a bare array.

### Links into Brightspace

- Applies to: `get_assignments`, `get_upcoming_due_dates`, and `get_assignment_files`.
- Assignments, quizzes and due dates each carry a `url` field that links into Brightspace.
- For group assignment folders, `get_assignments`, `get_assignment_files` (both discovery and file reading), and `get_upcoming_due_dates` resolve the learner's group. They look within the folder's `GroupTypeId` category. They use the same cached membership helper as `get_my_groups`.
- Individual folders (missing or null `GroupTypeId`) use `grpid=0`. Group folders use their actual group identifier. See [D2L's folder reference](https://docs.valence.desire2learn.com/res/dropbox.html#Dropbox.DropboxFolder).
- If membership is missing, inaccessible or ambiguous, or the group category metadata is invalid, the tool returns the course home. That result has `urlKind: "course-home"` and a `urlNote` that directs the learner to Assignments.
- When the membership request was refused (403/404) or failed, that course-home result also has `groupMembershipUnavailable: true`, and its `urlNote` says the membership couldn't be read rather than that the learner has no group. **Why:** the same "did not identify a unique group" note was returned whether or not the membership had been read, so an agent could tell a student they had no group when the server never checked (#451).
- A resolved folder has `urlKind: "assignment"`.

### Feedback fields

- Applies to: `get_assignments`, `get_my_grades`.
- On assignment rows, `feedbackStatus` is one of:
  - `retrieved`: the API returned a feedback record.
  - `restricted`: the read returned 403.
  - `unavailable`: the read returned 404 or a null response.
  - `error`: another read failed.
- Grade rows carry `gradeObjectId`, `feedbackStatus` and `feedbackUrl`.
  - `feedbackStatus` is `retrieved` when public comments were returned. Otherwise it is `unavailable`.
  - `feedbackUrl` is the quiz's `feedbackUrl` when the row is linked to a quiz. Otherwise it is the gradebook URL.
- Assignment rows carry `feedbackCommentsStatus`. It is `retrieved` when overall or rubric comments were returned, and `unavailable` otherwise. A score-only record never implies that comments were retrieved.
- Both tools add `feedbackStatusNote` when comments were not returned.
- Malformed, non-text public comment fields are not treated as comments. Another usable public text representation is kept when available; otherwise comments remain unavailable, not confirmed absent.
- Assignments also carry a course gradebook `feedbackUrl`.
- The feedback URLs point to a place where published feedback can be checked. They are not per-evaluation links.
- A null comment, a missing feedback record, or a permission failure does not prove that published feedback is absent in Brightspace.
- These tools do not scrape HTML pages. They do not open a restricted quiz viewer.

### Instructor and TA access

- Applies to: `get_dropbox_submissions`, `get_dropbox_user_submissions`, `get_dropbox_feedback` (when given another user's or a group's id), and `download_dropbox_submission_file`.
- These tools read every student's submissions and feedback for a course. Brightspace grants that only to course staff.
- A student who calls one of them gets the note "Instructor or TA access required for this course" with a 403, rather than a generic or broken-looking error.
- `get_dropbox_folders` and `get_rubrics_for_object` read the same folder listing that a student's own client reads. They are not gated up front.
  - A 403 from that list is a `permission` error, but it does not say "Instructor or TA access required". It says Brightspace refused to list the course's assignment folders. It names the likely causes (not enrolled in that course, or Assignments hidden from the student's role) and points to `get_my_courses` (`readFolders` in `src/tools/dropbox.ts`).
    - **Why:** students can read this list, so the staff-only message sent them the wrong way (#437).
- A 404 (no folders, no submissions, folder not found) returns an empty list or null with an explanatory `note`. It is not a failure. `get_dropbox_user_submissions` also sets `submissionsUnavailable: true`, because its 404 does not prove that nothing was submitted.
- All dropbox tools are read-only. No tool in this server posts a grade or feedback back to Brightspace.

### Writing to disk

- Applies to: `download_file` (disk mode), `download_course_files`, `download_dropbox_submission_file`, `get_syllabus` (when `downloadPath` is given), `export_due_dates_calendar`.
- `downloadPath` must be an absolute path to a directory that already exists. The server does not create it. Create the folder first if needed. The one exception is `export_due_dates_calendar` with no `downloadPath`, which creates `~/Documents/Brightspace`.
- Every tool that writes to disk applies the destination rules. The rules, the manifest, name cleaning and the implementation are in [downloads.md](../internals/downloads.md).

### HTML converted to Markdown

- Applies to: every tool that returns course content, announcements, discussions or descriptions as Markdown.
- A `javascript:` or `data:` link becomes plain text. The link is dropped, not followed.
- D2L's per-session query parameters (`d2lSessionVal`, `d2lSecureSessionVal`, and the cache-busting `_`) are stripped from every remaining link and image (`src/utils/html-converter.ts`).

### Update notice

- Applies to: every tool.
- An available-update notice, when due, is an additional, throttled text block on a tool result, including some sign-in errors. Its block index is not fixed: for example, inline file output can already have metadata and file-content blocks before the notice.

## Skills

The server serves six skills over MCP, using the Skills extension (SEP-2640, extension id `io.modelcontextprotocol/skills`). A skill is a Markdown file that tells an assistant when and how to do something. They are loaded by name, not called like a tool.

| Skill | What it teaches |
|-------|-----------------|
| `sign-in-help` | What to tell the student and what to call next when sign-in needs the phone, shows an approval number, has a stale session, or fails (each sign-in message and its fix) |
| `download-course` | Saving a whole course with `download_course_files`: choose a folder, preview, the whole-course options, and how to report what could not be read |
| `weekly-briefing` | A 7-day rollup across all courses: due dates, calendar events, new announcements and grade changes, with what could not be read named |
| `grade-check` | Checking grades against assignments and rubrics, verifying missing credit in the browser, and estimating scores |
| `study-plan` | A study plan for the next N days from due dates and calendar events |
| `course-summary` | A summary of the syllabus, content, assignments and grades for one course, including any limits on the outline |

- **Who sees them:** only a client on protocol 2026-07-28 that supports the extension. Claude Code 2.1.331 or newer loads them. A client that opens with `initialize` (any older revision) is not offered them, and sees the same capabilities as before.
- **How a client reads them:** `skills/list` and `skills/get` return each skill's name, description and file digests. `resources/read` returns a file at `skill://<name>/SKILL.md`. The server declares `resources` for this.
- **Where they live:** the `skills/` folder in the repository, shipped in the npm package. Each skill is a folder holding a `SKILL.md` (and optionally more `.md` files). Never a script or a binary.
- **Stable:** the skill names (all six). The text inside may change in any release. See [STABILITY.md](../../STABILITY.md#skills).
- **Kept true by CI:** `tests/docs/skills.test.ts` fails when a skill names a tool, argument or sign-in kind that no longer exists. How they are loaded: [architecture.md](../internals/architecture.md#skills).

## Tasks

Only `download_course_files` answers with a task, and only a 2026-07-28 client that lists the Tasks extension in the `_meta` of that call is given one. A client on an older revision never sees the extension in the server's capabilities, and is never sent a task.

- **Which AI apps:** Claude Code 2.1.304 or newer in a terminal, the Agent SDK or GitHub Actions. The VS Code extension, local desktop sessions and subagents need 2.1.331 or newer. An app running with `MCP_PROTOCOL_NEGOTIATION=v1` or `legacy` does not speak 2026-07-28 and gets the plain answer. [Claude Code: MCP tasks](https://code.claude.com/docs/en/mcp) has the full list.
- **Start:** `tools/call` answers `{resultType: "task", taskId, status: "working", statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs}`. `ttlMs` is counted from creation: while the task works it is the call's time limit (`maxMinutes`) plus one hour, and once it has finished it is the hour from then. `pollIntervalMs` is 5000.
  - Before it makes a task, the server reads who you are from Brightspace once, inside the call. If you need to sign in (or the saved session was revoked), that sign-in happens in the call, with the usual approval prompt, and the task is made as soon as it has finished.
  - If the client cancels during that read, no background download starts. Once a task is returned, the client can poll it after reconnecting.
  - No task is made when a `dryRun` is asked for, when all 32 slots are working, when the runtime is shutting down, or when that read still fails. Those calls run to the end, as for any other client.
- **`tasks/get {taskId}`:** the same fields with `resultType: "complete"`. `statusMessage` is the progress while `working`.
  - A `completed` task carries `result` (the tool answer). A `failed` task carries `error: {code, message}`; it is used when the work stopped unexpectedly or did not finish within its time limit plus 5 minutes ("stopped: did not finish within N minutes").
  - A `cancelled` task says the files already saved are kept.
- **`tasks/cancel {taskId}`:** acknowledged at once with an empty result. The task keeps reading `working`, "Stopping…", until the pull has actually stopped (and the folder's lock is released), and then reads `cancelled`. A task that already finished is left as it is. The server logs the first request to stop a running download locally, without the task ID or download details. This does not require anonymous diagnostics.
- **`tasks/update {taskId, inputResponses}`:** acknowledged with an empty result and otherwise ignored. No task here ever asks its client for input, so nothing is outstanding.
- **An unknown or expired `taskId`** is JSON-RPC error -32602 ("Failed to retrieve task: Task not found"). A client that did not list the extension and calls `tasks/get`, `tasks/cancel` or `tasks/update` gets -32021.
- **Sign-in during a task:** if the session ends mid-run and the sign-in needs your phone, the task ends `completed` with an `isError` result that has the approval number in its text, the same as a client that cannot be asked gets. Relay the number, wait for the approval, and call `download_course_files` again: files already saved are skipped.
  - That answer is handed over once. The first `tasks/get` that reads it completed removes it, and one never read is removed after 10 minutes, so an approval number is not kept around.
  - If the response to that `tasks/get` is lost, the retry sees "unknown task" (-32602). Just call `download_course_files` again: files already saved are skipped.
- **How long a task is kept:** a finished task and its result are kept for one hour after it finished, then removed. A working task is not removed: it ends with its own time limit (`maxMinutes`).
  - Tasks live in memory in the shared runtime, at most 32 at once. The runtime does not stop while a task is working or a result is still kept, so it stays up for at most an hour after the last task finished. A result is lost if the runtime stops some other way (a restart, the computer sleeping).
  - When the runtime stops, working tasks are asked to stop, and it waits up to 30 seconds for them.
- Not offered: `tasks/result`, `tasks/list`, `notifications/tasks`.
