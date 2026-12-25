# Anonymous tool diagnostics

For someone adding a tool or investigating a failure, this page explains what the [optional diagnostics report](../sign-in.md#optional-details) can tell you. Use [the private dashboard](architecture.md#reading-the-private-dashboard) to compare stages and reasons by server version and OS family.

## What counts

The registered handler starts one observation in the call's async context. Discovery, unknown tool names and arguments rejected by the SDK before dispatch never start one.

Each handler selects fixed operation and stage labels where the work happens. The observer accepts categories and file sizes only. It never parses MCP answers, headers other than Content-Length, logged text or exception messages. A typed exception can supply a fixed reason through its class, HTTP status or known filesystem error code.

A call contributes one outcome. An error or pending approval takes priority over a partial read. An answer that returned some courses while another needed sign-in is partial. A partial read takes priority over a fallback. Among partial reads the first observed issue wins, so parallel reads can expose different issues on different runs. A normal page boundary can appear as a pagination stage. A successful response envelope alone does not establish completeness.

For background sync the call outcome is accepted. Ordinary tool counters still count that call once, as they did before. A separate completion observation records the final result, cancellation or watchdog timeout. Polling contributes nothing. Never add these rows to ordinary tool counts or assume two observations describe the same task.

## Coverage

| Tool | Operation and evidence |
|---|---|
| `download_course_files` | Preview, content or extended sync. Destination, per-file failure, cap, deadline, interrupted session, incomplete extras and task completion. |
| `download_dropbox_submission_file` | Staff lookup, metadata, fetch, size checks, validation and disk publication. |
| `download_file` | Topic, linked file, submission, assignment or announcement. Destination, fetch, size checks, validation, inline representation, extraction and publication. |
| `export_due_dates_calendar` | One or many courses. Destination, missing deadline sources, unreadable dates, submission checks and calendar publication. |
| `get_announcement_files` | List, metadata or extraction. Missing announcement or file, size refusal, unreadable or truncated text. |
| `get_announcements` | One or many courses. Enrollment, unread news, access refusal and pagination. |
| `get_assignment_files` | List, metadata or extraction. Missing folder or attachment, size refusal, unreadable or truncated text. |
| `get_assignment_rubric` | Folder lookup, rubric listing and assessment read failures. |
| `get_assignments` | One or many courses. Incomplete inventory, folder lists, submission reads and quiz discovery. |
| `get_available_groups` | One or many courses. Identity lookup, enrollments, category reads and unread sign-up groups. |
| `get_calendar_events` | One or many courses. Window validation, enrollment and failed event reads. |
| `get_classlist_emails` | Paged classlist and filtered email visibility. No addresses or class sizes. |
| `get_course_content` | Tree or module search. Unread modules, progress unavailable and depth truncation. |
| `get_discussions` | Overview, forum or topic. Forum, topic and post reads, including refused sublists. |
| `get_dropbox_feedback` | Individual or group route. Identity resolution, permissions and missing feedback route. |
| `get_dropbox_folders` | Staff folder access, missing route and response formatting. |
| `get_dropbox_submissions` | Listing with or without feedback. Missing folder, truncated list and failed feedback reads. |
| `get_dropbox_user_submissions` | Listing with or without feedback. Unavailable submissions and feedback requests. |
| `get_my_courses` | Active or all enrollments. Enrollment reads and courses hidden by settings. |
| `get_my_grades` | One or many courses. Gradebook access and quiz lookup coverage. No marks or item counts. |
| `get_my_groups` | Membership, category visibility, classlist access and member-page fallback. |
| `get_roster` | Staff or full classlist. Role lookup, fallback, incomplete roles and truncation. |
| `get_rubrics_for_object` | Folder match and unread rubric criteria. |
| `get_server_info` | Local session read and runtime snapshot construction. No account, timezone or settings values. |
| `get_syllabus` | Overview, external discovery, attachment, PDF extraction and optional disk save. |
| `get_upcoming_due_dates` | One or many courses. Assignment, quiz, discussion and calendar reads, invalid dates and hidden courses. |
| `get_video_transcript` | Topic or direct resolution, LTI launch, supported provider, captions absent, blocked access and pagination. |
| `get_whats_new` | Ledger or sync folder. Inventory, unreadable saved state and files that could not be verified. |
| `mark_course_files_saved` | Mark, mark all or unmark. Inventory, refused items and ledger writes. |
| `search_course` | Modules, news, forums, topics and ranking. A failed source leaves a partial search. |
| `sign_in` | Session check, visible or headless launch, joining, pending approval and saved-session verification. |
| `sign_out` | Local or everywhere. Cancellation, storage cleanup and remote confirmation. |

## File evidence

**Why:** A Windows report in #555 showed only `rejectedFile`. That category covers size, naming and integrity failures. The [download rules](downloads.md#one-file-download_file) remain unchanged.

A metadata refusal uses the listed size. A header refusal uses Content-Length. A capped or interrupted stream gives a lower bound on bytes received. A completed body gives its actual byte range, even when a header understated the size. Unknown stays unknown. Ranges separate zero and use inclusive upper bounds of 1, 3.5, 10, 25, 50, 100, 500, 1024 and 2048 MiB, followed by over 2 GiB. Never interpret a lower bound as the full size.

For `download_file`, inline mode checks the listed size, Content-Length and the read itself against 10 MiB. An otherwise displayable image over 3.5 MiB but within 10 MiB yields a description fallback. Disk streaming has a 2 GiB cap. A syllabus attachment stays subject to its 50 MiB buffer cap even for disk output. Multi-file sync has no single file size.

## Transport and storage

This extra creates a separate in-memory buffer per runtime. Equal rows combine across apps. The client sends at most 40 rows per request after an independent 75 to 105 second delay. The buffer caps distinct rows at 1,000 and each count at 100,000. Reports can be lost on exit or transport failure. The client never retries them because there is no deduplication key.

`POST /v1/diagnostics` accepts only version 2, OS family, server version and fixed rows. Both ends check [the same vocabulary](../../src/utils/diagnostic-schema.ts). The Worker rejects malformed batches before storage and enforces the 16 KiB limit on the stream.

D1 sums each combination into a UTC receipt-day total. It stores no per-request record, batch or installation ID, hash, client, school, architecture, IP, location or task ID. Only the aggregate survives for 30 UTC days. Rare combinations can still be distinctive. There is no public read route.

[Collector rollout](architecture.md#collector-rollout) covers the upgrade. Keep the table above and [the MCP coverage test](../../tests/telemetry/worker.test.ts) in sync with registration.

<!-- A line for trying the new checks. It is never merged. -->
