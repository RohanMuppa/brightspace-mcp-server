# Brightspace MCP Server

[![npm version](https://img.shields.io/npm/v/brightspace-mcp-server.svg)](https://www.npmjs.com/package/brightspace-mcp-server)
[![npm downloads](https://img.shields.io/npm/dt/brightspace-mcp-server.svg)](https://www.npmjs.com/package/brightspace-mcp-server)
[![License: MIT](https://img.shields.io/github/license/RohanMuppa/brightspace-mcp-server.svg)](LICENSE)
[![Ouroboros Sentinel Verified](https://api.ouroboros-sentinel.dev/badge/RohanMuppa/brightspace-mcp-server.svg)](https://ouroboros-sentinel.dev/trust/RohanMuppa/brightspace-mcp-server)

Ask your AI about your classes. It reads Brightspace for you. Never open Brightspace to hunt for a due date again.

It only reads Brightspace. It never submits, edits, or deletes anything there.

- **Plan your week.** "What's due in the next 7 days across all my classes? Put the biggest ones first."
- **Know where you stand.** "I have a 78 in ECE 264. What do I need on the final to get an A?"
- **Learn from your mistakes.** "Why did I lose points on Lab 3? Check my feedback against the rubric."
- **Make study material.** "Make a one-page crib sheet for Exam 2 from the lecture videos and slides." Or: "Quiz me on Week 5."
- **Find anything fast.** "Where does the syllabus say how late work is graded?"
- **Download a whole course** to a folder on your computer. Run it again later and it only fetches what's new.
- **Review a lecture.** "Summarize the lecture review from Professor Leisure."

It works with Claude Desktop, Claude Code, Cursor, ChatGPT Desktop, Windsurf, [Gemini CLI](docs/troubleshooting.md#common-problems), and any app that supports [MCP](https://modelcontextprotocol.io) (a standard way for AI apps to use tools).

## Install

Install [Node.js](https://nodejs.org/) 22 or newer. Then pick one way.

**Way 1. Let your AI do it.** Paste this into an AI app that can use a terminal, like Claude Code, Codex, or Cursor:

```
Install the Brightspace MCP server for me. Follow the steps at
https://raw.githubusercontent.com/RohanMuppa/brightspace-mcp-server/main/LLMs.md
```

It sets up your apps and gives you one command to run in a terminal. Type your password in that terminal, not in the chat.

**Way 2. Do it yourself.** Run this in a terminal and answer the questions:

```bash
npx -y brightspace-mcp-server@latest setup
```

If your school is in the table below, add its flag, like `--purdue`, so you skip typing the address.

Then restart your AI app and ask a question. Your first question signs you in. If your phone asks you to approve, approve it.

Your password is kept in your computer's password store, never in a file. On a Mac, choose **Always Allow** when Keychain asks.

Using another AI app? Add the command `npx -y brightspace-mcp-server@latest` to its settings. Help is in [docs/troubleshooting.md](docs/troubleshooting.md).

## Does my school work?

If your school uses D2L Brightspace, yes. These schools sign in automatically:

| School | Flag |
|--------|------|
| Purdue | `--purdue` |
| SUNY | `--suny` |
| Western University | `--western` |
| TU Delft | `--tudelft` |
| CUNY | `--cuny` |
| Leiden University | `--leiden` |
| McGill University | `--mcgill` |
| Memorial University of Newfoundland | `--mun` |
| Javeriana Cali | `--javeriana` |
| Ngee Ann Polytechnic | `--ngeeann` |
| Utrecht University | `--utrecht` |
| Any other D2L school | none. Paste your Brightspace address at setup |

How each school signs in is in [docs/sign-in.md](docs/sign-in.md#per-school-notes).

## What you can ask

- "What's due in the next 48 hours?"
- "Put everything I still have to turn in this month on my calendar, with a reminder an hour before."
- "What's new in ECE 264?"
- "Why did I lose points on the analysis part of the lab?"
- "Find the midterm review slides."
- "What did the professor say about the exam in Tuesday's lecture video?"
- "Who are the TAs for ECE 264?"
- "Build me a study schedule for the week."

If Brightspace hides something, the answer says "unknown", not "none".

## Tools

Your AI picks from 32 tools. You never call them yourself. Every argument is in [docs/reference/tools.md](docs/reference/tools.md).

| Tool | What it does |
|------|--------------|
| `get_my_courses` | Lists your courses |
| `get_my_grades` | Shows your grades |
| `get_upcoming_due_dates` | Shows what is due soon |
| `export_due_dates_calendar` | Saves your unfinished deadlines as a calendar file for Apple Calendar, Google Calendar or Outlook |
| `get_calendar_events` | Shows calendar events |
| `get_assignments` | Shows assignments and your submissions |
| `get_assignment_rubric` | Shows how an assignment is graded |
| `get_assignment_files` | Reads assignment attachments |
| `get_rubrics_for_object` | Gets the rubrics on any graded item |
| `get_announcements` | Reads announcements |
| `get_announcement_files` | Reads announcement attachments |
| `get_discussions` | Reads discussion posts |
| `get_course_content` | Shows the modules and files in a course |
| `search_course` | Searches inside a course |
| `get_syllabus` | Reads the syllabus |
| `get_video_transcript` | Reads what was said in a lecture video |
| `download_file` | Reads or saves files, including Jupyter notebooks |
| `download_course_files` | Saves many files from a course |
| `get_whats_new` | Shows what your instructor released that you have not saved yet |
| `mark_course_files_saved` | Marks files you already have |
| `get_roster` | Lists the people in a course |
| `get_classlist_emails` | Gets class email addresses |
| `get_my_groups` | Shows your groups |
| `get_available_groups` | Shows groups you can join |
| `get_dropbox_folders` | Instructors and TAs: lists assignment folders |
| `get_dropbox_submissions` | Instructors and TAs: lists submissions |
| `get_dropbox_user_submissions` | Instructors and TAs: shows one student's submissions |
| `get_dropbox_feedback` | Instructors and TAs: reads feedback |
| `download_dropbox_submission_file` | Instructors and TAs: saves a submitted file |
| `sign_in` | Signs you in |
| `sign_out` | Signs you out |
| `get_server_info` | Shows the version and status |

Some apps also offer skills. They are listed in [docs/reference/tools.md](docs/reference/tools.md#skills).

## Download a whole course

Ask your AI or run this command:

```bash
npx -y brightspace-mcp-server@latest sync --course 123456 --dest ~/Courses/ECE-264
```

After sign-in, retry for missing files. [What's new](docs/reference/tools.md#get_whats_new) recognizes same-folder renames. For moves, give your AI the new path. See [docs/reference/cli.md](docs/reference/cli.md#sync) and [docs/internals/downloads.md](docs/internals/downloads.md).

## Signing in

Asking a question signs you in. When your school asks for a second step, the number to approve shows up in the answer. Approve it on your phone. If you get stuck, run this in a terminal:

```bash
npx -y brightspace-mcp-server@latest auth
```

Want fewer phone approvals? See [fewer 2FA prompts](docs/sign-in.md#fewer-2fa-prompts). To sign out, ask your AI to sign you out. Everything else about signing in is in [docs/sign-in.md](docs/sign-in.md). What each sign-in message means is in [docs/troubleshooting.md](docs/troubleshooting.md#what-each-sign-in-message-means).

## Settings you might want

These [settings](docs/reference/settings.md) are optional.

| Setting | What it does |
|---------|--------------|
| `D2L_INCLUDE_COURSES` / `D2L_EXCLUDE_COURSES` | Show or hide courses by id |
| `D2L_ACTIVE_ONLY=false` | Include past courses |
| `D2L_HEADLESS=false` | Show the sign-in window |
| `D2L_REMEMBER_MFA=true` | Reduce MFA prompts. Avoid on shared computers |
| `D2L_DOWNLOAD_ROOTS` | Allow additional download folders |
| [Usage reports](docs/sign-in.md#usage-reports) (`D2L_ANONYMOUS_TELEMETRY`) | On by default for everyone (random installation ID). `false` disables all reporting. New installs also share school and diagnostics. |

## Something not working?

Run this first. It checks your setup and tells you what to fix:

```bash
npx -y brightspace-mcp-server@latest doctor
```

Still stuck? Read [docs/troubleshooting.md](docs/troubleshooting.md), or [open an issue](https://github.com/RohanMuppa/brightspace-mcp-server/issues) and paste what the terminal printed.

## More

- [Run one server for all your chats](docs/shared-server.md)
- [Privacy: what is stored where](docs/sign-in.md#whats-stored-where)
- [Contribute](CONTRIBUTING.md), [what will not break](STABILITY.md), [what changed](CHANGELOG.md)

MIT license. By [Rohan Muppa](https://github.com/rohanmuppa).
