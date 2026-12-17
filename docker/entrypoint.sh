#!/bin/sh
# Container entrypoint: start an unlocked Secret Service keyring, then run the
# server command. How to run the image: docs/docker.md.
set -eu

fail() {
  echo "Brightspace MCP (container): $*" >&2
  exit 1
}

# A secret from a file (a Docker or Compose secret) or, failing that, from the
# environment. Windows line endings are dropped here, trailing newlines by $().
# Compose mounts a secret file with its owner and mode from the host, so a file
# that is there but unreadable gets its own message, not "no secret".
# Why: on a VPS whose login was uid 1001, `chmod 600 secrets/*` locked out the
# container's node user (uid 1000) and the old message said the password was
# missing (first real deployment, 2026-12-16).
read_secret() {
  file="$1"
  fallback="$2"
  if [ -n "$file" ] && [ -e "$file" ] && [ ! -r "$file" ]; then
    fail "cannot read $file. Make the files in secrets/ readable with: chmod 644 secrets/* (the folder's chmod 700 still keeps other users of the server out; docs/docker.md#if-something-goes-wrong)."
  fi
  if [ -n "$file" ] && [ -r "$file" ]; then
    tr -d '\r' <"$file"
  else
    printf '%s' "$fallback"
  fi
}

KEYRING_PASSWORD_FILE="${KEYRING_PASSWORD_FILE:-/run/secrets/keyring_password}"
HTTP_TOKEN_FILE="${HTTP_TOKEN_FILE:-/run/secrets/http_token}"

keyring_password="$(read_secret "$KEYRING_PASSWORD_FILE" "${KEYRING_PASSWORD:-}")"
unset KEYRING_PASSWORD
[ -n "$keyring_password" ] || fail "no keyring password. Put one in secrets/keyring_password (see docs/docker.md) or set KEYRING_PASSWORD. It encrypts your saved Brightspace password and session on the data volume."

if [ -z "${D2L_HTTP_TOKEN:-}" ]; then
  token="$(read_secret "$HTTP_TOKEN_FILE" "")"
  if [ -n "$token" ]; then
    D2L_HTTP_TOKEN="$token"
    export D2L_HTTP_TOKEN
  fi
fi

# The server saves secrets through secret-tool, which needs a Secret Service on
# a D-Bus session bus. A restarted container keeps its old, dead socket file.
rm -rf "$XDG_RUNTIME_DIR"
mkdir -p "$XDG_RUNTIME_DIR" "$HOME/.local/share/keyrings"
chmod 0700 "$XDG_RUNTIME_DIR" "$HOME/.local" "$HOME/.local/share" "$HOME/.local/share/keyrings"
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile --syslog-only \
  || fail "could not start the D-Bus session bus."
printf '%s' "$keyring_password" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1 \
  || fail "could not start gnome-keyring."
gnome-keyring-daemon --start --components=secrets >/dev/null 2>&1 || true
unset keyring_password

# Prove the keyring is unlocked now, so a wrong password fails here and not
# halfway through a sign-in. The probe item holds no secret.
probe="$(date +%s)"
if ! printf '%s' "$probe" | timeout 10 secret-tool store --label="Brightspace MCP container check" --collection=default \
      service brightspace-mcp-server-container-check username probe 2>/dev/null \
   || [ "$(timeout 10 secret-tool lookup service brightspace-mcp-server-container-check username probe 2>/dev/null)" != "$probe" ]; then
  fail "the keyring on the data volume did not unlock. Check that secrets/keyring_password holds the password the keyring was created with (docs/docker.md#if-something-goes-wrong)."
fi

exec node /app/build/index.js "$@"
