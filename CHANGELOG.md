# Changelog

What changed in each published version, newest first. Every PR that ships to users adds a line under its version here ([how](docs/internals/releasing.md)). Write the line for someone who uses the server: say what they will notice, not what the code does.

A change that can break something a caller relied on is marked **Changed behaviour**. What may and may not change is in [STABILITY.md](STABILITY.md).

Entries up to 5.2.1 were generated from the merged PR titles. Versions before 5.0.0 are in the [GitHub releases](https://github.com/RohanMuppa/brightspace-mcp-server/releases) and the git history.

## 8.4.1 (2026-12-29)

- fix: superscripts, subscripts and `<math>` formulas in course content, assignments and announcements stay readable in Markdown instead of being flattened (for example, `H<sub>2</sub>O`, `x<sup>2</sup>` and MathML fractions).
- feat: `get_course_content`, `get_assignments` and `get_announcements` accept `includeHtml: true` (off by default) to return the original HTML with Brightspace session tokens stripped alongside the Markdown, preserving colors, highlights and custom styling.

## 8.4.0 (2026-12-29)

- feat: ask "what's new in all my classes?" and get every active course's new files in one answer. `get_whats_new` now works without a `courseId`: it lists each course in `courses`, and names any course it could not read in `unreadCourses` instead of calling it empty. Your course settings still apply, and a course they hide is named so your AI app can ask for it. A call with a `courseId` works as before.
- "What's new in my classes?" warns when Brightspace returns an incomplete course list (`enrollmentListIncomplete`), and still lists the courses it knows about.
- fix: a course that Brightspace lists twice is read and counted once in answers that cover all courses: what's new, due dates, calendar events and open group sign-ups.
- fix: when the record of what you saved is damaged for one course, `get_whats_new` says so for that course and keeps the records it can read. `mark_course_files_saved` refuses to mark everything in that course until its records can be read.
- fix: long tables in course materials, such as syllabi and announcements, take less time to read. The rows, links and column headings stay the same.
- The text your AI app reads now says that `get_whats_new` only lists new files, that `download_file` pulls them, and that `mark_course_files_saved` pulls nothing.

## 8.3.10 (2026-12-29)

This release is about honest answers: when Brightspace does not answer, or answers with something unreadable, the server says so instead of saying there is nothing.

**When Brightspace sends no usable answer**

- `get_announcements` and `get_discussions` say when there really is nothing: no announcements, forums, topics or posts. The answer gains `confirmedNone: true` and a short notice. It is never added when something could not be read, is hidden, or needs a sign-in, or when a topic hides posts until you post or a moderator approves them.
- fix: these no longer look empty or complete when a list could not be read: course downloads and previews, `get_whats_new`, announcements across all courses, announcement and assignment files, assignment folders, quizzes and quiz attempts, assignment due dates (also in calendar exports), the syllabus search of course LTI links, one student's submissions, the class roster and class emails, and open group sign-ups when a course's request fails (a 403 or 404 still counts as no sign-ups). New fields say what was not read: `enrollmentListIncomplete`, `unreadRoster`, `unreadAttachmentLists`, `submissionsUnavailable`, and `tocUnreadEntries` in `sync --json`.
- fix: **Changed behaviour** `get_dropbox_user_submissions` answers a 404 with `submissionsUnavailable: true`, because a 404 does not prove that nothing was submitted.
- fix: **Changed behaviour** `sync` exits 1 when the Content file list could not be read in full, or 2 with `--module` when that module could not be checked. It still keeps and reports the files it saved.
- fix: `get_assignments` keeps the quizzes it did read when a later page is missing, and no longer guesses how many attempts are left when Brightspace gives no limit.
- fix: one empty row in the combined calendar feed no longer hides a course's events.
- fix: `get_syllabus` shows an overview that Brightspace sends only as plain text. When you asked to save the attachment and the overview is missing, it says the attachment was not checked and nothing was saved.
- fix: `get_dropbox_feedback` shows rubric comments that Brightspace sends only as HTML, and rubric scores and comments are read from both forms Brightspace uses.
- fix: one unreadable comment no longer hides the rest of your grades. A saved `feedback.md` keeps your score and says "unknown" where that comment would be.

**Downloads and course sync**

- fix: a course download or other call that takes longer than 5 minutes is no longer cut off with "Could not reach the shared Brightspace runtime: terminated". Your app and the download can still have their own time limits. If the shared server freezes, a fresh one takes over within about a minute. A call that was already running may be started again or end with an error that says to call again.
- fix: when two downloads pick the same file name at the same moment, both files are kept.
- fix: when a file cannot be saved, the answer says why: the disk is full, the folder is locked or not yours to write to, or the drive is read-only. This covers every tool that saves a file, `sync`, and the folders and feedback files it makes.
- fix: a download folder you may not open, or a path that runs through a file, gets advice instead of "An unexpected error occurred".
- fix: cancelling a course download while the server checks your sign-in no longer leaves it running in the background.
- Cancelling a call leaves a line in the app's server log and in `runtime.log` that says which call it was and how long it ran. A download running in the background leaves only a general line in `runtime.log`.
- fix: a preview that reaches the file cap says how to see more, instead of telling you to run the same preview again.
- fix: `sync --dry-run --notify` sends no desktop notification when sign-in fails.
- fix: a locked temporary file no longer marks a saved file as failed. A repeat course download that changes nothing no longer rewrites its records. An HTML file that starts with blank space is reported as HTML, and an empty download is no longer called a network failure.
- fix: a staff download that is refused for its size closes its connection.

**Finding things**

- `search_course` finds a file by its uploaded name, even when its title in Brightspace is different.
- When an attachment ID is wrong, `get_assignment_files` lists what your AI app needs to save each file that does exist.
- fix: a video transcript keeps a sentence that is said again after a pause.
- fix: the description of `get_video_transcript` names the right filters, and the one of `get_course_content` says that `moduleTitle` still reads the whole tree.

**Setup, sign-in and commands**

- fix: **Changed behaviour** `doctor` refuses an unknown flag or extra argument with exit 2 instead of ignoring it, and `doctor --help` prints usage without running the checks.
- fix: **Changed behaviour** `auth --everywhere` and `auth --this-computer` without `--logout` exit 2 and print the usage. They used to start a sign-in.
- fix: a terminal sign-in that failed because of the connection no longer tells you to update your saved password.
- fix: setup saves a backup before it replaces a damaged `mcpServers` value in an app's config file.
- fix: `schedule --list` reports a schedule folder it cannot read and exits 1.
- fix: a course ID in `D2L_INCLUDE_COURSES` or `D2L_EXCLUDE_COURSES` that is too large is ignored with a warning instead of being rounded to another ID.
- fix: the request rate limit no longer stalls for a long time when your computer's clock is set back.
- The sign-in help skill restores missing packages before it repairs the browser, and the README says what to put in a bug report.

## 8.3.9 (2026-12-29)

- fix: when two of your AI apps saved course files at the same moment, one file was now and then forgotten without a word, and `get_whats_new` listed it as not saved. That no longer happens.
- fix: two course downloads that start at the same moment into the same folder no longer both run. The second is told that one is already running.
- fix: on Windows, a course download that starts just as another one into the same folder ends no longer fails with an `EPERM` error.
- fix: on Windows, the shared server could fail to start with `EPERM` when several chats were waiting for it after the last one had died without cleaning up. It now starts.
- fix: on Node 22 and 24, the shared server could take 4 seconds to stop after a cancelled question. It now stops as soon as the questions in progress are answered.
- fix: the shared server could take 3 seconds longer to stop right after it refused a request that was too large. It no longer waits for that connection.
- Saving a course's files takes less work on the disk, most of all on Windows. Where files may be saved has not changed.
- chore: the server is now compiled with TypeScript 7. Nothing should look different: the compiled files are identical.

## 8.3.8 (2026-12-24)

- feat: install it in Gemini CLI as an extension, with the six skills ([how](docs/troubleshooting.md#common-problems)). It will show up in the [Gemini CLI extension gallery](https://geminicli.com/extensions/browse/).

## 8.3.7 (2026-12-23)

- docs: the README now says how many tools there are (32).

## 8.3.6 (2026-12-19)

- feat: **Changed behaviour** basic [usage reports](docs/sign-in.md#usage-reports) are now on by default for everyone. That includes installations that were off because nobody had answered the question, and servers with no `config.json`, such as Docker. To turn them off, set `D2L_ANONYMOUS_TELEMETRY=false` or `DO_NOT_TRACK=1` and restart your app. If you already said no, or already set either variable, reporting stays off.
- Setup and your AI app no longer ask about usage reports or print anything about them. A new installation still shares its school and anonymous diagnostics. An existing one shares no extras it had not already chosen. Change them in [`telemetryExtras`](docs/reference/settings.md#files-on-disk).

## 8.3.5 (2026-12-15)

- fix: asking your AI app to sign in now sends a new prompt right after a missed one. `sign_in` was refused for 5 minutes and told you to open a terminal. Other tools still wait out the pause, and their answer now says `sign_in` can send a new prompt.
- fix: optional usage reports no longer count a sign-in that is waiting for phone approval as a failed sign-in.

## 8.3.1 (2026-12-14)

- fix: **Changed behaviour** `download_file`, `get_syllabus`, `download_dropbox_submission_file`, `download_course_files` and `export_due_dates_calendar` refuse a network folder such as `\\server\share` unless it is listed in `D2L_DOWNLOAD_ROOTS`. Before, the server opened that folder to check it, and on Windows that alone sends your Windows sign-in to the computer named in the path. A mapped drive letter such as `Z:\` still works.
- fix: a crafted page or caption file can no longer make the server spend minutes checking whether your session expired or reading a video's captions.

## 8.3.0 (2026-12-14)

- Excel attachments and course files now show cell addresses, numbers and inline text. A spreadsheet could previously show only its labels.
- If Brightspace denies access to course progress or returns a response that isn't a list, `get_course_content` reports completion as unknown. It could previously mark every topic unfinished.
- All-day events stay on the calendar and upcoming list until midnight in the server's local time zone. They could disappear hours early or linger into the next day.
- You can read the instructions and code in a Jupyter notebook (`.ipynb`) from course content, assignments or announcements. The server shows the cells in order without running code. It leaves out saved output and keeps the complete notebook when you save it to disk.
- Maintenance release. Your tools, saved settings, sign-in and downloads work the same way. No setup changes are needed.

<!-- refactor/reduce-mcp-code through 9e8ecd0, unreleased. Shared HTTP handling, course reads, sign-in messages, download checks and test fixtures remove duplication. Assignment and module tests control reply order after timers fired out of order on macOS Node 22 in #550. -->

## 8.2.0 (2026-12-14)

- You can now choose [school, Node CPU architecture and additional Stats](docs/sign-in.md#optional-details) separately. Architecture and Stats are off by default. Stats links tool names, counts and outcomes to a hashed installation ID for 30 days. Turning reporting off stops all reporting, including diagnostics.
- Separate anonymous diagnostics now cover all 32 tools. Download reports distinguish size limits, incomplete transfers and validation failures without sending filenames or installation IDs. **Changed behaviour:** a new installation shares its school and anonymous diagnostics by default after setup shows a notice. Type `none` in setup or set `D2L_ANONYMOUS_TELEMETRY=false` to keep them off. Installations set up before 8.2.0 stay off unless you choose them.

<!-- 2026-12-14, feat/anonymous-tool-diagnostics c56f5e6. Applied D1 migration 0002 and deployed Worker 258ee73b. The npm client awaits merge. -->

<!-- 2026-12-14, feat/opt-in-school-analytics, 3188e01. Applied D1 migration 0001 and deployed Worker 3fc567c0. The npm client awaits merge. -->

## 8.1.6 (2026-12-14)

- `download_file` stops reading oversized inline files sooner and tells you when to use a browser instead of retrying on disk.

## 8.1.5 (2026-12-14)

- The npm page shows total download counts instead of a build status badge. The examples include a lecture review request.

## 8.1.4 (2026-12-13)

- Existing users can choose whether to [share usage reports](docs/sign-in.md#usage-reports) on their first tool call in a supporting app or during setup. The question appears once. New installations show a notice and enable reporting by default.

<!-- 2026-12-13, t3/setup-telemetry-tests through af09a68, unreleased. The app and setup share a locally saved reporting choice. -->

## 8.1.3 (2026-12-13)

- [Usage reports](docs/sign-in.md#usage-reports) are on by default after interactive setup shows the notice and saves your settings. To opt out, set `D2L_ANONYMOUS_TELEMETRY=false` or `DO_NOT_TRACK=1` and restart the app.

<!-- 2026-12-13, t3/brightspace-client-telemetry through 646bd50. Cloudflare Worker and D1 deployed. Client release pending. -->

## 8.1.2 (2026-12-12)

- `get_whats_new` checks files in batches and recognizes renames in the original folder. It flags uncertain matches so you can confirm your copy before downloading again (#541).
- **Changed behaviour**. When checking or marking saved files, use the original file and folder paths. These checks now skip symbolic links (#541).
- `get_course_content` starts reading modules while completion data loads. A shorter outline marks skipped modules and warns that its counts are partial. Course search also warns if it reaches the depth limit (#542).
- `get_my_grades` preserves zero scores and links to each gradebook to check for rows Brightspace can omit, even when category totals include them. Repeated feedback takes less time to display (#543).
- `repair` lets slow Chromium downloads finish, even during quiet gaps between files. It reports the reason if installation stops, including a timeout (#547).

<!-- 2026-12-12, fix/elliot-course-tools through d6b2ba0, unreleased. Saved-file records keep optional file identities in version 1. Browser installation checks the temporary folder between downloads. -->

## 8.1.1 (2026-12-12)

- Asking for grades, a rubric and a file together now gives the full sign-in instructions once. When another app changes or cancels the approval, a follow-up checks for the latest number. Number prompts cover Duo Mobile too.
- Sign-in now checks for a readable, valid session before saying it succeeded.
- Signing out or switching accounts in another app stops new requests from using a course list that was still loading for the previous account.
- Downloading a linked handout can start sign-in. Course downloads and previews no longer report a saved course or zero files while sign-in blocks the file list.
- Setup reports disabled Codex entries and leaves them off unless you ask to replace them.
- Headless setup and `auth` show the current approval number as soon as it appears. A timeout no longer prints the expired number again. If a Duo approval number is too long to relay in chat, the assistant can now direct you to the terminal immediately.
- **Changed behaviour**. A failed sign-in now exits 1 in the full wizard and no longer prints “Setup complete!”. Interactive setup exits 2 when its prompts would go to a file or pipe. Cancelling a prompt prints a message and exits 130 so scripts can tell that setup stopped.

## 8.1.0 (2026-12-10)

8.1.0 changes no tool name, argument or setting. `get_assignments` adds fields.

- fix: if you submitted an assignment more than once, `submission` is now your latest one. It could be an older one. Each assignment also lists every submission (`submissions`, newest first, with who submitted) and how many there are (`submissionCount`), and links to your submission history page (`submissionHistoryUrl`). When the list cannot be read, the count and list are `null`, never zero.
- fix: when Brightspace attaches released feedback to more than one of your submissions, you get the one on the latest.

## 8.0.0 (2026-12-09)

8.0.0 renames one tool and adds one. It changes no setting, no flag and no other tool.

- **Changed behaviour:** the tool `get_unsaved_course_files` is now `get_whats_new`, at the maintainer's instruction. The old name is gone: there is no alias, so a client or saved prompt that calls `get_unsaved_course_files` gets "unknown tool" and must call `get_whats_new`. Its arguments (`courseId`, `moduleId`, `syncFolder`) and every field of its answer (`unsaved`, `unsavedNote`, `savedFileMissing`, `complete` and the rest) are unchanged, and `mark_course_files_saved` keeps its name. It was renamed because "what's new in this course" is what students ask. The text your AI reads now says what is new and what the instructor released.
- feat: ask your AI to put your deadlines in your calendar. The new tool `export_due_dates_calendar` saves your unfinished assignments, quizzes and graded discussion topics for the next 30 days (up to 365) as an `.ics` file you can open or import into Apple Calendar, Google Calendar or Outlook, one event each with the course, the due time and a link back to Brightspace. `reminderMinutesBefore` adds an alert and `courseId` limits it to one course. Assignments you submitted and quizzes you finished are left out. Discussion topics are always kept, because Brightspace does not say how many posts one needs. An item whose submission state could not be read is kept and named. Importing a newer export updates the events already in your calendar instead of duplicating them. The file goes in `~/Documents/Brightspace` (created if missing) or the folder you name, under the same rules as downloads. If anything was not read (a course or source that failed or refused, a sign-in still pending, a course your settings hide, a due date that is not a date), the answer says so, the file name ends in `-partial` and the calendar is named `(incomplete)`, so a partial calendar is never passed off as complete. It changes nothing in Brightspace.

## 7.0.0 (2026-12-09)

7.0.0 changes no tool name, argument, setting or answer.

- **Changed behaviour:** the four MCP prompts `weekly_briefing`, `grade_audit`, `study_planner` and `course_summary` are removed, which 5.8.0 deprecated and said would go in a later major version. A client that listed them in a picker no longer sees them, the server no longer declares a `prompts` capability, and `prompts/list` and `prompts/get` fail as any unknown method does. The skills `weekly-briefing`, `grade-check`, `study-plan` and `course-summary` do the same jobs, but only a client on MCP 2026-07-28 is served skills; ask the assistant for the same thing in plain words otherwise.

## 6.0.9 (2026-12-08)

6.0.9 changes no tool name, argument, setting or answer.

- The server is ready to answer a little sooner after your AI app starts it (about 60 ms less on a quiet computer), and a question asked right away is answered sooner: the course reads it needs start earlier and no longer queue behind reads nobody asked for.
- It remembers your school's API versions for a day, in a new small file `api-versions-<letters and numbers>.json` in your session folder, one per school. It holds no password or token. The server deletes it if Brightspace refuses a request made with it, or you can delete it to make the server look again.

## 6.0.8 (2026-12-08)

6.0.8 changes no tool name, argument, setting or answer.

- fix: a file saved to disk could come out empty, or be refused as "File is empty (0 bytes)", with no error about the connection. It happened rarely, mostly on Windows, when the system cleared memory just as a download began. The download now takes hold of the file's data before it does anything else, so the whole file is saved.

## 6.0.7 (2026-12-08)

6.0.7 changes no tool name, argument, setting or answer.

- The README adds an example for making a crib sheet from lecture videos and slides.

## 6.0.6 (2026-12-08)

6.0.6 changes no tool name, argument, setting or answer.

- The README shows more useful example questions, and there is now a Contributing page for people who want to help.

## 6.0.5 (2026-12-08)

6.0.5 changes no tool name, argument, setting or answer.

- perf: the first `get_announcements` after the server starts is faster. When you are already signed in and the saved sign-in is still valid, the server now also reads each course's announcements in the background, right after the grades. That is one more request per course at startup (13 on the account measured), sent no more than 12 at a time like every other request. It never signs you in, never refreshes the sign-in and never asks for approval on your phone, and a refused or failed read is dropped. The announcements are kept for 5 minutes, as before, so a question asked later than that reads them again. Measured on a real 13-course Purdue account, median of 7 runs, each on a freshly started server, first question 2 s after the server started: 0.25 s on 6.0.4, 0.07 s now (5.14.2: 0.47 s). A question sent within a fraction of a second of the server starting is no faster. `get_my_grades` is unchanged in speed. The answers are identical.

## 6.0.4 (2026-12-08)

6.0.4 changes no tool name, argument, setting or answer.

- `get_course_content` answers faster for a course with modules inside modules: the inner modules are read at the same time as their parents instead of after them (about 0.61 s to 0.54 s on a real course).

## 6.0.3 (2026-12-08)

6.0.3 changes no tool name, argument, setting or answer.

- perf: the first `get_my_grades` after the server starts is faster. When you are already signed in and the saved sign-in is still valid, the server now also reads each course's grades in the background right after it reads the course list. That is one more request per course at startup (13 on the account measured), sent no more than 12 at a time like every other request. It never signs you in, never refreshes the sign-in and never asks for approval on your phone, and a refused or failed read is dropped. The grades are kept for 2 minutes, as before, so a question asked later than that reads them again. Measured on a real 13-course Purdue account, median of 7 runs, each on a freshly started server, first question 2 s after the server started: 0.39 s on 6.0.1, 0.15 s now (5.14.2: 1.11 s). A question sent within a fraction of a second of the server starting is no faster. Separately, `get_my_grades` now asks for the slower grade reads before the quiz lists, which makes a call that reads everything fresh about 0.09 s faster. The answers are identical.

## 6.0.2 (2026-12-08)

- docs: the README is rewritten to be short and simple.

## 6.0.1 (2026-12-08)

6.0.1 changes no tool name, argument, setting or answer.

- perf: the first question after the server starts no longer waits for the course list. When you are already signed in and the saved sign-in is still valid, the server reads that list in the background as it starts. It never signs you in, never refreshes the sign-in and never asks for approval on your phone; with no valid sign-in it does nothing. Measured on a real 13-course Purdue account, median of 7 runs, each on a freshly started server, first question 1.5 s after the server started (5.14.2, then 6.0.0, then 6.0.1): `get_my_courses` 0.26 s, 0.12 s, 0.013 s; `get_my_grades` 1.11 s, 0.50 s, 0.40 s; `get_announcements` 0.47 s, 0.40 s, 0.32 s; `get_upcoming_due_dates` 7.9 s, 0.83 s, 0.71 s. A question sent within a fraction of a second of the server starting still waits for that read and is no faster. What is left in `get_my_grades` and `get_announcements` is Brightspace's own answer time for the per-course reads: 26 and 13 requests, 12 at a time.

## 6.0.0 (2026-12-07)

6.0.0 has no breaking changes to tools, settings or files: every tool name, argument and answer is the same, and nothing was removed or renamed. It is numbered 6 at the maintainer's request. 5.14.0 and 5.14.1 below were never published to npm; their changes reached npm in 5.14.2.

- perf: tools answer much faster. Measured on a real 13-course Purdue account, median of 5 runs, each on a freshly started server: the first question, asked 1.5 s after the server started, `get_upcoming_due_dates` 7.9 s to 1.0 s, `get_assignments` 17.9 s to 1.8 s, `get_course_content` 3.3 s to 0.7 s, `get_my_grades` 1.1 s to 0.56 s, `get_announcements` 0.58 s to 0.46 s, `get_my_courses` 0.29 s to 0.12 s. Later questions in the same chat: `get_my_grades` 1.7 s to 0.5 s, `get_course_content` 3.6 s to 0.66 s, `get_announcements` 1.6 s to 0.43 s, `get_upcoming_due_dates` 7.6 s to 0.84 s, `get_assignments` 16.2 s to 1.7 s. What is left is Brightspace's own answer time: a question waits for the course list (about 0.1 s) and then for the slowest of its per-course reads.
- perf: the server sends up to 12 requests to Brightspace at once, instead of pacing them at 8 a second after a burst of 20. A 429 from Brightspace still pauses every request that has not started, for as long as the longest 429 asked, and a cancelled question stops waiting at once. The running server keeps a connection to Brightspace open for 2 minutes between questions and looks up Brightspace's API versions as soon as it starts, so the first question does not wait for either. Commands that finish and exit (`sync`, `doctor`, `setup`) do not keep a connection open, and a network that reaches Brightspace through a proxy (`NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY`) still does.
- perf: `get_upcoming_due_dates` and `get_calendar_events` read the calendar for many courses in one request, and `get_assignments`, `get_course_content` and `get_my_grades` read a course's parts at the same time instead of one after another. The answers are the same.
- fix: set up Brightspace in Codex's `config.toml` even when the `codex` command is not on `PATH` (for example, Codex Desktop).
  - Setup never makes `config.toml` invalid: a `brightspace` entry written as dotted keys or an inline table is reported as different and left alone, comments above the next table survive a replace, and a symlinked `config.toml` is written through instead of being replaced by a regular file.
- New dependency: `undici`, pinned to an exact version, for the connection that stays open.

## 5.14.2 (2026-12-07)

- fix: downloading a whole course saved a file whose name has a `#` (`Workshop #1_notes.pdf`) under the part before the `#` (`Workshop`), without its extension. It now keeps the full name. A file already saved under a cut name keeps that name; delete it and download the course again to get the full name.

## 5.14.1 (2026-12-05)

- docs: start with the AI install prompt to set up multiple apps in one pass. The terminal wizard is still available.
- fix: set up Brightspace in the current Antigravity MCP configuration.

## 5.14.0 (2026-12-03)

- feat: Utrecht University (`--utrecht`). Brightspace at UU goes through SURFconext to UU's own Solis-ID page, which automatic sign-in could not fill in before ("password submit button did not appear"). Sign-in now fills in the Solis-ID page and answers its authenticator-code page from a saved authenticator key (setup option 3), so it needs nothing from your phone. Without a saved key, `auth` asks for the code in the terminal. Automatic sign-in enters your password on login.uu.nl and your code on mfa.uu.nl. See [Per-school notes](docs/sign-in.md#per-school-notes).

## 5.13.1 (2026-12-02)

- fix: on Windows, a file you download could be rejected as "empty" right after it was saved, and recording a saved file could be skipped while another copy of the server was writing the same list. Both now work. 5.12.0 and 5.13.0 never reached npm, so 5.13.1 is the first release with their changes below.

## 5.13.0 (2026-12-02)

- feat: `get_syllabus` now returns the text of a Simple Syllabus, the syllabus Purdue requires for every course from Fall 2026, instead of only a link. It finds your course in your school's public Simple Syllabus library by its subject, number, section and term, and returns the syllabus as markdown in a new `simpleSyllabus` field with its source link. `matchConfidence` is `exact` when the document names your Brightspace course and `likely` when it matched on subject, number, section and term alone, in which case the assistant should ask you to confirm it. When it cannot be sure, or the library cannot be reached, you get `ambiguous`, `not-found`, `unmatched`, `no-content` or `unavailable` with a note, and never text that might be the wrong section. None of those means your course has no syllabus. Only the course's subject, number and section are sent to the school's library site, and your sign-in, name and course id are not. Every field `get_syllabus` returned before is unchanged. See [the tool reference](docs/reference/tools.md#get_syllabus).

## 5.12.0 (2026-12-02)

- feat: when you sign out, you choose "this computer only" or "everywhere". Everywhere also ends your session on your school's Brightspace server and gives you a Microsoft link that signs your school account out on other devices. Your saved password and authenticator key stay either way. In a terminal, `auth --logout` asks, or takes `--this-computer` or `--everywhere`. An AI app that signs you out without choosing gets the same sign-out as before. See [Signing out early](docs/sign-in.md#signing-out-early).
- **Changed behaviour:** `fresh-user` never touches your saved authenticator key, in any mode. The `--reset-authenticator` option from 5.11.0 is removed and is now an unknown option.

## 5.11.0 (2026-12-02)

- feat: new `fresh-user` command for maintainers and contributors who want to retry the install a new student gets. It sets aside the `brightspace` entry in each AI app that setup registers, your saved settings, your saved sign-in and your saved password, and `fresh-user --restore` puts them all back. Your saved authenticator key stays unless you add `--reset-authenticator`. It never signs you out, and it runs only when you type it yourself in a terminal: never in CI or from an AI agent's shell. See [the command reference](docs/reference/cli.md#fresh-user).
- fix: when sign-in fails, the answer now names the full `npx -y brightspace-mcp-server@latest setup` command instead of `brightspace-setup`, which works only on a global install. When the password store is locked on a Mac, it now says to choose Always Allow in Keychain.
- docs: each fact now has one home, and every page says who it is for. AI agents and students now find the right page first.

## 5.10.0 (2026-11-30)

- fix: when sign-in needs a Microsoft Authenticator number, every AI app now gets it in the first answer, as soon as the number exists, so the assistant can show it to you right away. Before, in an app that runs several requests together and can show an approval box (such as T3 Code), the number could take about 50 seconds to reach the chat, and an app on MCP 2026-07-28 showed it only in the box. Every answer in a batch now carries the number instead of "another call has the number". The approval box still appears, on the assistant's next try while you approve, and still finishes the request once you approve.

## 5.9.1 (2026-11-30)

- fix: under WSL, a Windows drive root such as `/mnt/c` is now refused as a download folder, as `C:\` already is on Windows (folders on the drive, such as `/mnt/c/Users/you/Documents`, still work); `download_file` and `get_syllabus` keep a real `%25` in a file's name instead of saving `a%25b.pdf` as `a%b.pdf`; and a 0-byte file (a syllabus attachment, or `download_file` without `downloadPath`) now says it is empty on Brightspace instead of "format could not be identified" (#436).

## 5.9.0 (2026-11-29)

- feat: on AI apps that support MCP Tasks (Claude Code 2.1.304 or newer in a terminal; 2.1.331 or newer in VS Code, the desktop app and subagents; on MCP 2026-07-28), `download_course_files` now returns at once and keeps downloading in the background. The app shows progress such as "14 of 37 files" and can cancel, which stops cleanly and keeps the files already saved. The final answer is the same text as before. Apps without Tasks, older versions, and a `dryRun` get the answer when the download ends, exactly as before. If you need to sign in, that happens first in the chat as before, and the download then continues in the background. If the session ends mid-download, the task ends with the approval number in its answer (kept until it is read once, or 10 minutes): approve it and ask again. Cancel reads "Stopping…" until the download has really stopped. A finished task and its result are kept one hour, and the shared runtime stays up for that hour. Fixed with it: a download longer than an hour no longer lets a second download into the same folder take over its lock (#498).

## 5.8.0 (2026-11-29)

- feat: four more skills for AI apps that support them (Claude Code 2.1.331 or newer, on MCP 2026-07-28): `weekly-briefing`, `grade-check`, `study-plan` and `course-summary`. They do what the four prompts do, and say what could not be read instead of reporting it as none. **Deprecated:** the prompts `weekly_briefing`, `grade_audit`, `study_planner` and `course_summary` still work exactly as before and stay at least until 6.0.0 (#498, #232).

## 5.7.0 (2026-11-29)

- feat: the server now offers two skills to AI apps that support them (Claude Code 2.1.331 or newer, on MCP 2026-07-28): `sign-in-help` for approving sign-in on your phone and fixing sign-in problems, and `download-course` for saving a whole course without mistaking what could not be read for nothing. Apps on older versions see exactly what they saw before (#498).

## 5.6.0 (2026-11-28)

- feat: the server now also speaks MCP 2026-07-28, so an AI app that supports that newer version connects to it and gets the same tools and answers. Apps on older versions are served exactly as before. On the new version, the in-chat sign-in approval box works through that version's "input required" answer instead of a question sent mid-call, with the same text and the same fallback to the number in the answer (#498).

## 5.5.0 (2026-11-28)

- chore: updated the MCP library the server is built on. Nothing should look different: the same tools, answers and error messages, and it still speaks the same protocol versions to your AI app (#498).

## 5.4.0 (2026-11-28)

- feat: in AI apps that can show a question mid-answer (MCP elicitation), a sign-in that needs your Microsoft Authenticator approval now shows the number in the chat and waits, so you approve it and the answer arrives without a second question. If you decline, or the app can't show it, you get the number in the answer as before (#498).

## 5.3.9 (2026-11-28)

- fix: `get_available_groups` for all courses now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, in a new `hiddenCourseIds` field and the note, so your AI no longer reports a hidden course as having no open group sign-ups (#499).

## 5.3.8 (2026-11-27)

- fix: `get_calendar_events` for all courses now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, in the notice, so your AI no longer reports a hidden course as having no exams or events (#496).

## 5.3.7 (2026-11-26)

- fix: `get_upcoming_due_dates` for all courses now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, in the notice, so your AI no longer reports a hidden course as having nothing due (#492).

## 5.3.6 (2026-11-25)

- fix: `get_announcements` for all courses now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, in a new `hiddenCourseIds` field and the notice, so your AI no longer reports a hidden course as having no new announcements (#490).

## 5.3.5 (2026-11-24)

- fix: `get_assignments` for all courses now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, in a new `hiddenCourseIds` field and the notice, so your AI no longer reports a hidden course as having nothing due (#488).

## 5.3.4 (2026-11-22)

- fix: `get_my_grades` for all courses now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, in a new `hiddenCourseIds` field and the notice, so your AI no longer reports a hidden course as having no grades (#486).

## 5.3.3 (2026-11-21)

- fix: `get_my_courses` now says when your course settings (`D2L_CURRENT_ONLY`, `D2L_INCLUDE_COURSES`, `D2L_EXCLUDE_COURSES`) hid some of your courses, and which ones, so your AI no longer tells you you are not enrolled in a course it simply was not shown (#484).

## 5.3.2 (2026-11-20)

- fix: `get_discussions` now returns forum descriptions, and topic descriptions in the list of all forums, with their links and with text Brightspace keeps only in the formatted version. Before, they could come back without URLs or empty. `search_course` finds words in those descriptions too (#481).

## 5.3.1 (2026-11-20)

- chore: dependency updates: Playwright 1.65.1 (the browser used for sign-in), dotenv 18.0.10, sanitize-filename 1.6.5 and turndown 7.2.5. Nothing should look different.

## 5.3.0 (2026-11-20)

- feat: on macOS, the sign-in approval number now also shows as a system notification, so a sign-in nobody is watching does not go stale. `D2L_NOTIFY=0` turns every notification off.
- feat: `sync --notify` shows a notification when new files arrive or the sign-in has expired, and says it could not check (never "0 new files") when part of a run failed.
- feat: `schedule` runs a course sync every day at a time you choose, through a per-user launchd agent (macOS); `schedule --list` and `schedule --remove` manage it. No secrets are written into the agent file.

## 5.2.25 (2026-11-20)

- fix: `get_rubrics_for_object` now lists the criteria, levels, points and descriptions of rubrics Brightspace sends in its documented grouped shape, instead of returning them with no criteria. A rubric that arrives without criteria is marked `criteriaUnavailable: true` with a notice, so it no longer reads as empty (#459).

## 5.2.24 (2026-11-19)

- fix: the whole-course pull no longer saves assignments or announcements into a folder you already had. If your destination has a file or folder called `assignments` or `announcements` (any capitalisation), the extras go in `Assignments (2)` or `Announcements (2)` instead.
- fix: dates in `feedback.md` now show your local time and zone first, then the exact instant (`2026-10-01 21:37 (America/Indianapolis) · 2026-10-02T01:37:00.000Z`). The first run after this rewrites an unedited `feedback.md` once.

## 5.2.23 (2026-11-19)

- fix: on Windows, starting the shared runtime no longer fails or hangs for 30 seconds when antivirus or another chat briefly has its address file open. It retries, and if the file still cannot be written the chat now says why straight away.

## 5.2.22 (2026-11-19)

- fix: the whole-course options now say when they did not run (a stopped run, or a reached file cap, is "not checked", never "0 assignments"), treat a missing file list or a failed feedback lookup as unknown instead of none, stop reading further assignments once a cap is hit, never move existing Content (a module that would share the extras folder's name is saved under the next free name), fit extra names inside the Windows path limit, keep `feedback.md` text inert (no live links or images), and refresh `feedback.md` in place in every `existing` mode unless you edited it. A sync folder made by 5.2.21 with the options on keeps working: its assignment and announcement files are still recognised, so `feedback.md` is still refreshed and nothing is downloaded twice. `download_course_files` also accepts `everything`, the include options and `dryRun` sent as the text "true" or "false", which some clients do when they have an older tool list cached.

## 5.2.21 (2026-11-19)

- feat: `download_course_files` can now save the whole course in one call. New options `includeSubmissions` (your own submitted files, a `feedback.md` per assignment with the score, comments and rubric, and the feedback attachments Brightspace lists), `includeAssignmentFiles` (the instructor's attachments), `includeAnnouncementFiles`, and `everything: true` to turn all three on. They are all off by default, so a call without them behaves as before. Files go under `Assignments/` and `Announcements/` in the destination, and a rerun skips what is on disk and refreshes `feedback.md` after grading unless you edited it. Anything Brightspace did not answer is reported as unknown, never as none. The syllabus is still separate (`get_syllabus`).

## 5.2.20 (2026-11-19)

- fix: `download_file` with `folderId` and `fileId`, and `download_dropbox_submission_file`, now request a submission file from the route Brightspace actually serves. They asked for a path ending in `/download`, which Brightspace answers with "not found", so no submission file could be downloaded on any school.

## 5.2.19 (2026-11-19)

- fix: `download_file` with `folderId` and `fileId` now saves your own submission files on schools where Brightspace nests them one level down, instead of answering "not found" with an empty file list. The same fix applies to `get_dropbox_submissions`, `get_dropbox_user_submissions` and `download_dropbox_submission_file`. When a submission has no files, the answer says so.
- fix: `download_course_files`, `get_unsaved_course_files` and the `sync` command now say they cover the Content area only, and name the tools for what they skip: your own submissions and feedback, assignment and announcement attachments, the syllabus. "These are not missing from the sync" no longer reads as "the whole course is saved". `get_unsaved_course_files` adds a `notCovered` field; every existing field is unchanged.

## 5.2.18 (2026-11-19)

- fix: `get_unsaved_course_files` labels the topic types in `tableOfContents.topicTypes` as `File` and `Link` when Brightspace gives no numeric type, instead of `File/?` and `Link/?`. A topic with no type at all is `unknown`. The key is `File/1` only when both parts exist, and the answer's note says what the two parts are.

## 5.2.17 (2026-11-19)

- feat: tell the server which course files you already have. The new `mark_course_files_saved` tool records topics as saved without downloading them (with the path of your copy if you know it, or just the topic), can mark everything currently unsaved when you say so, and can undo a mark. `get_unsaved_course_files` counts these in `savedCount` and shows them in `markedSavedCount`, since the server never checked a file for them. It also now gives each entry's `title` and `lastModified`, and a `tableOfContents` block (`topics`, `modules`, `unreadEntries`, `topicTypes`) so the counts can be checked: the topics listed in `nonFileCounts` plus `fileTopicCount` add up to `tableOfContents.topics`, and if `get_course_content` shows more topics than that, Brightspace's table of contents does not include them. `download_course_files` prints the same total. A network path (`\\host\share` or `//host/share`) is refused for a mark and for `syncFolder`, and dropped from the saved record, so a request cannot make the computer contact another host. A mark with a path is shown as marked and its file is still checked, a mark never replaces a download's record while its file exists, and a mark or unmark that changes nothing no longer rewrites the saved record.

## 5.2.16 (2026-11-19)

- fix: `download_course_files` and `sync` no longer wait for the saved-files record before downloading. 5.2.15 took a lock on that record first, which on a slow or busy computer could use up a short time limit so that nothing downloaded. The folder is now remembered when the run ends, and only if it holds saved files. `download_file` also no longer waits more than half a second for that record before answering.

## 5.2.15 (2026-11-19)

- feat: a reliable "what don't I have yet" for a course, by Brightspace topic id instead of dates. The new `get_unsaved_course_files` tool lists the course's file topics you have not saved, treats files saved by `download_file` (into any folder, under any name) and by `download_course_files` or `sync` as saved, lists a saved file you deleted under `savedFileMissing`, and says so (`complete: false`, `stateUnreadable`, a notice) instead of returning "nothing new" when a record or the course's contents could not be read. `download_file` now records each content topic it saves to disk in `~/.brightspace-mcp/saved-topics.json`. The tool also says when records could not be trusted: a damaged ledger is set aside and reported (`stateUnreadable`, `complete: false`) until you delete the set-aside file, a sync folder or drive that is not found is not read as "not saved", and unsaved is described as "no record of saving", so a file you have from another source is not downloaded again without asking. The `get_course_content`, `download_file` and `download_course_files` descriptions now tell the agent to use it, and never to conclude a file is absent from `modifiedSince`, which cannot see a file uploaded before it was released.

## 5.2.14 (2026-11-19)

- fix: `get_course_content` with `moduleTitle` now finds modules nested inside other modules, such as "HW12" inside "Homeworks". Each match comes back with its full contents and a `path`. When no title matches, a notice says so and points to `search_course`. With `modifiedSince`, each module now lists the topics the filter dropped in `hiddenByFilter` (and counts dropped sub-modules in `hiddenModulesByFilter`), and a notice and the tool description say a file uploaded early and released later is missed, so the filter must not be used to conclude a file is absent.

## 5.2.13 (2026-11-19)

- fix: `get_upcoming_due_dates` now lists an assignment whose instructor set only an availability end date and no due date. It shows as `type: "assignment"` with that end date as `dueDate` and as `endDate`. Before, it was missing from the list, or showed up only as a generic "Availability Ends" calendar event when the course calendar could be read. This matches how quizzes already fall back to their end date (#460).

## 5.2.11 (2026-11-17)

- fix: `get_announcements` across all courses no longer lets "couldn't read this course" pass for "no new announcements". A course whose announcements Brightspace refused or failed to return is now named in `unreadCourses` (with its name and HTTP status) and in a notice telling the agent not to report it as empty, instead of appearing only as a bare id in `pagination.unavailableCourseIds` (#456).

## 5.2.10 (2026-11-16)

- fix: `download_course_files` on Windows no longer cuts every file and folder name to about 30 characters because one path somewhere in the course was too long. Only the names on a path that is actually over the length limit are shortened now, so files like "Minimum Technology Requirements.html" keep their full names, and a path just a few characters over the limit is shortened to fit instead of failing as too long (#453).

## 5.2.8 (2026-11-16)

- fix: a group assignment whose group membership Brightspace refused or failed to return no longer says "Brightspace did not identify a unique group". In `get_assignments`, `get_assignment_files` and `get_upcoming_due_dates` that row still links to the course home, but now carries `groupMembershipUnavailable: true` and a `urlNote` that says the membership couldn't be read, so the agent doesn't tell you that you have no group (#451).

## 5.2.7 (2026-11-15)

- fix: `get_syllabus` now finds a syllabus tool (e.g. Simple Syllabus) set up as an LTI 1.3 (LTI Advantage) link, and lists it in `externalSyllabusSources`. When it finds no external source, `externalSyllabusDiscovery` now says the course navbar wasn't checked (`notChecked: ["course-navbar"]`), because Brightspace has no API for navbar links, so an empty answer is no longer read as "this course has no syllabus" (#449). **Changed behaviour:** in that case `externalSyllabusDiscovery` is now present with `complete: false`, and a course with no overview no longer gets the message "No syllabus/overview found for this course."

## 5.2.6 (2026-11-15)

- fix: `get_assignments` no longer lets "couldn't read the assignment list" pass for "no assignments due". A course whose assignment (dropbox) list Brightspace refused or failed now carries `assignmentListUnavailable` and `assignmentListNote`, and without `courseId` a course that couldn't be read at all is named in `unreadCourses` and the `notice` instead of vanishing from the answer (#447).

## 5.2.5 (2026-11-14)

- fix: `get_available_groups` now says in `note` why each open sign-up is in `unreadCategories`: it names the category and course, says whether Brightspace refused access (403) or found no group list (404), and says open groups there aren't listed, so the agent doesn't report that sign-up as full or closed (#433).

## 5.2.4 (2026-11-13)

- fix: `get_my_groups` no longer lets "couldn't read the groups" pass for "you're in no group". It adds `groupsUnavailable` when Brightspace refuses the course's group list, and `unreadCategories` when it refuses some categories, and on a 403 the note says membership is unknown (#442).

## 5.2.3 (2026-11-12)

- fix: when Brightspace refuses `get_dropbox_folders` or `get_rubrics_for_object`, the error no longer says "Instructor or TA access required", because students can read that list. It says you may not be enrolled in that course, or the course may hide its Assignments tool, and suggests checking the course id with `get_my_courses` (#437).

## 5.2.2 (2026-11-11)

- docs: one short install page for agents (`LLMs.md`), one rules file for contributors (`AGENTS.md`), and the tool, command and setting reference moved to `docs/reference/` and `docs/internals/`. The install prompt in the README is now one sentence.
- docs: this changelog.
- chore: log lines no longer state a hand-counted number of tools.
- ci: tests fail on a broken doc link, a doc naming a file that is gone, an install page that grows past its limit, or a version with no changelog entry.

## 5.2.1 (2026-11-10)

- fix: say when get_course_content couldn't read completion progress (#431) (#432)
- docs: explain every sign-in message, add contributor rules, and fail CI when docs drift (#430)

## 5.2.0 (2026-11-09)

- feat: download or sync a whole course: the `download_course_files` tool and the `sync` command (#425)
- **Changed behaviour:** every tool that saves to disk (`download_file`, `download_dropbox_submission_file`, `get_syllabus`, `download_course_files`, the `sync` command) now refuses some destinations it used to accept: the home folder itself, a drive root, any path through a hidden (dot) folder, `~/Library` outside `CloudStorage` and `Mobile Documents`, system folders, the Windows system folders and `AppData`, and device paths. Everything else still works. An operator can allow a folder anyway with `D2L_DOWNLOAD_ROOTS`. The full list is in [docs/internals/downloads.md](docs/internals/downloads.md).
- feat: a new download error kind, `empty`, reports a 0-byte file as empty on Brightspace instead of "format could not be identified".
- feat: `get_course_content` marks `ContentService` topics (embedded video) with `embeddedMedia: true`.
- fix: a download that ends before its Content-Length is reported as incomplete and leaves nothing behind.
- ci: publishing is serialized and only ever moves npm's `latest` forward.

## 5.1.44 (2026-11-09)

- fix: give a resent MFA number its own approval window (#426)

## 5.1.43 (2026-11-09)

- fix: register Claude Desktop where the Windows Store app reads its config (#422)
- ci: create the GitHub release when a version is published to npm (#413)

## 5.1.42 (2026-11-07)

- fix: fail dropbox submission tools on a rejected credential (#420) (#421)

## 5.1.41 (2026-11-06)

- fix: say when get_assignment_rubric couldn't read the rubric (#418) (#419)

## 5.1.40 (2026-11-06)

- feat: add Memorial University of Newfoundland (--mun) sign-in (#416)

## 5.1.39 (2026-11-05)

- fix: say when get_syllabus couldn't read the syllabus attachment (#415)

## 5.1.38 (2026-11-04)

- chore: release 5.1.38 so the trash 10 dependency cleanup reaches npm (#411)
- chore: bump trash to 10 to drop glob 7, inflight and minimatch 3 (#408)

## 5.1.37 (2026-11-04)

- fix: say when get_classlist_emails leaves out people with a hidden email (#410)

## 5.1.36 (2026-11-03)

- fix: say when get_roster couldn't read a course's instructors or TAs (#389)
- feat: add get_available_groups for groups a student can still join (#404)
- fix: list group member names when the classlist is unreadable (#403)
- fix: stop a terminal window flashing on Windows when a session expires (#396)

## 5.1.35 (2026-11-03)

- fix: say when get_course_content couldn't read a module's contents (#406)

## 5.1.34 (2026-11-02)

- fix: say when get_discussions couldn't read a forum's topics or a topic's posts (#399)

## 5.1.33 (2026-11-02)

- fix: say when get_roster couldn't read a course's instructors or TAs (#397)

## 5.1.32 (2026-11-01)

- fix: say why get_my_groups member names are null when the classlist can't be read (#394)

## 5.1.31 (2026-10-31)

- chore: drop the unused cacheTTLs client option and turn on unused-code checks (#392)

## 5.1.30 (2026-10-30)

- chore: dependency updates

## 5.1.29 (2026-10-29)

- fix: stop false "could not be reached" sign-in failures and needless sign-in windows (#385)

## 5.1.28 (2026-10-29)

- fix: say when get_upcoming_due_dates couldn't read a course's assignments, quizzes, discussions or calendar (#384)

## 5.1.27 (2026-10-28)

- fix: cap how far Office text extraction inflates a ZIP so a crafted attachment can't exhaust memory (#381)

## 5.1.26 (2026-10-28)

- feat: add a sign_in tool so an AI app can start a sign-in itself (#379)

## 5.1.25 (2026-10-27)

- fix: keep a tag's later attributes when an earlier quoted value contains ">" (#378)

## 5.1.24 (2026-10-27)

- fix: leave a quiz's bestScore null while its attempts await grading instead of reporting 0 (#375)
- fix: reject normalized authorities in enforced course-file links (#373)

## 5.1.23 (2026-10-25)

- fix: let auth --logout cancel a background sign-in an AI app started, as sign_out does (#369)

## 5.1.22 (2026-10-25)

- fix: report a pending or refused sign-in from search_course, course files and doctor instead of hiding it (#368)

## 5.1.21 (2026-10-25)

- fix: say what a retry and sign_out do to the MFA prompt, and report when Microsoft holds a new one back (#354)

## 5.1.20 (2026-10-25)

- fix: tell the user to paste a fresh credential when D2L_SESSION_COOKIE or D2L_ACCESS_TOKEN is rejected (#366)

## 5.1.19 (2026-10-25)

- feat: mint a Bearer token from D2L_SESSION_COOKIE over plain HTTP (#357)

## 5.1.18 (2026-10-25)

- fix: read a discussion topic from its forum's topic list and report forbidden posts as unavailable (#365)

## 5.1.17 (2026-10-25)

- fix: decode each HTML character reference once so an encoded ampersand stays literal (#361)
- fix: update locked transitive deps so npm audit passes again (#363)

## 5.1.16 (2026-10-24)

- fix: keep an out-of-range numeric character reference as written instead of throwing (#353)

## 5.1.15 (2026-10-24)

- fix: replace a shared runtime left behind when its pid or port now belongs to another process (#348)

## 5.1.14 (2026-10-24)

- fix: warn on malformed D2L_INCLUDE_COURSES / D2L_EXCLUDE_COURSES instead of showing every course (#343)

## 5.1.13 (2026-10-24)

- test: retry the install smoke test's rename while Windows still holds the folder (#359)

## 5.1.12 (2026-10-24)

- chore: dependency updates

## 5.1.11 (2026-10-24)

- test: keep a runtime from an earlier test out of the next one, and give cleanup time (#358)

## 5.1.10 (2026-10-24)

- fix: stop pagination on an unparseable absolute Next link instead of losing fetched pages (#325)

## 5.1.9 (2026-10-24)

- test: time out the idle-restart test at 60 s and print where it waited (#356)

## 5.1.8 (2026-10-24)

- fix: restore missing Chromium automatically and add installation-scoped repair (#346)

## 5.1.7 (2026-10-24)

- docs: say download_file disk destinations must already exist (#335)

## 5.1.6 (2026-10-24)

- fix: join auth child dev activity to its parent recovery and record the runtime version (#332)

## 5.1.5 (2026-10-23)

- fix: name the operation behind each dev activity HTTP status (#330)

## 5.1.4 (2026-10-23)

- test: name a leaked runtime on Windows instead of failing on a held temp folder (#351)

## 5.1.3 (2026-10-23)

- feat: record a safe error category for failed tools in the dev activity log (#331)

## 5.1.2 (2026-10-23)

- fix: read the credential store once at startup, in the shared runtime (#350)

## 5.1.1 (2026-10-23)

- feat: log timestamped startup phases before credential-store lookups (#313)

## 5.1.0 (2026-10-23)

- feat: start or reuse one shared runtime from the normal stdio command (#310)

## 5.0.13 (2026-10-23)

- fix: accept /content/enforced links as download_file coursePath (#309)

## 5.0.12 (2026-10-22)

- fix(setup): hide credentials in changed stdio registration diagnostics (#305)

## 5.0.11 (2026-10-22)

- fix: fail with usage on an unknown subcommand instead of starting stdio (#306)

## 5.0.10 (2026-10-22)

- fix: stop setup diagnostics from printing headers and URL secrets of HTTP registrations (#298)

## 5.0.9 (2026-10-22)

- fix: keep an app that uses the shared HTTP server as set up instead of suggesting stdio (#302)

## 5.0.8 (2026-10-22)

- fix: tell shared HTTP users to restart the server, not the client, to update (#301)

## 5.0.7 (2026-10-22)

- fix: finish an interrupted update instead of reporting Already up to date (#300)

## 5.0.6 (2026-10-22)

- fix: refuse to update a dirty, off-main, or diverged checkout and fast-forward only (#297)

## 5.0.5 (2026-10-21)

- fix: update a git checkout to the latest npm release instead of unreleased main (#299)

## 5.0.4 (2026-10-21)

- feat: give get_video_transcript failures a structured reason and recovery path (#283) (#286)

## 5.0.3 (2026-10-21)

- fix: read the student's feedback page when the submission list is refused (#282) (#287)

## 5.0.2 (2026-10-21)

- fix: get BoilerCast transcripts through Brightspace's LTI 1.3 launch (#281) (#314)

## 5.0.1 (2026-10-21)

- fix: save legacy Office originals that download_file was refusing as application/x-cfb when customFilename has a modern extension (#288)

## 5.0.0 (2026-10-21)

- chore!: require Node.js 22, dropping Node 20 (#289)
