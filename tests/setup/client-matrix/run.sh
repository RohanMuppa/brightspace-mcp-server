#!/bin/sh
# Run from the project root on macOS after npm run build.
set -eu
for tool in node python3 claude codex sandbox-exec; do
  command -v "$tool" >/dev/null || { echo "Missing $tool. Run on macOS with both client CLIs installed." >&2; exit 2; }
done
CLAUDE_TEST_BIN=$(command -v claude)
CODEX_TEST_BIN=$(command -v codex)
PYTHON_TEST_BIN=$(command -v python3)
export PYTHON_TEST_BIN
export CLAUDE_TEST_BIN CODEX_TEST_BIN
exec sandbox-exec -D "REAL_HOME=$HOME" -p '
(version 1)
(allow default)
(deny network*)
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc"))
(deny file-read* file-write*
  (subpath (string-append (param "REAL_HOME") "/.claude"))
  (literal (string-append (param "REAL_HOME") "/.claude.json"))
  (literal (string-append (param "REAL_HOME") "/.codex/config.toml"))
  (literal (string-append (param "REAL_HOME") "/.codex/auth.json"))
  (subpath (string-append (param "REAL_HOME") "/Library/Keychains"))
  (subpath (string-append (param "REAL_HOME") "/Library/Application Support/Claude"))
  (subpath (string-append (param "REAL_HOME") "/Library/Application Support/Codex")))
' node --test --test-concurrency=2 "$@" tests/setup/client-matrix/*.test.mjs
