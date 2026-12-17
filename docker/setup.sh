#!/bin/sh
# Sets up the Brightspace MCP server in Docker on this machine, and manages
# its token. The guide is docs/docker.md; `sh docker/setup.sh --help` lists
# the options.
#
# It never prints the server token or the keyring password, except the token
# with --show-token to a person at a terminal.
# Why: an AI agent that runs this would otherwise copy the token into its chat
# transcript (2026-12-16, the first deployment, where the token ended up in a
# chat and had to be replaced).
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

say() { printf '%s\n' "$*"; }
fail() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Set up the Brightspace MCP server in Docker on this machine.

  sh docker/setup.sh --<school> [options]          set up, start and sign in
  sh docker/setup.sh --url https://<address> [...]  the same, for a school with no flag

  --username <name>        your school username (sign-in asks if left out)
  --timezone <Area/City>   your time zone, such as Europe/Amsterdam (default UTC)
  --domain <name>          also serve it over HTTPS at this domain name, for
                           phone and cloud apps (see docs/docker.md first)
  --no-sign-in             stop before signing in; prints the command for the
                           person to run (use this when an AI agent runs setup)
  --no-start               only create the secrets and .env; start nothing

Run it again at any time with the same options: it keeps your secrets, settings
and sign-in, and rebuilds the server from the current files.

Managing the token:
  sh docker/setup.sh --show-token       show the server token (terminal only)
  sh docker/setup.sh --new-token        replace the token
  sh docker/setup.sh --disconnect-apps  sign out every app approved over HTTPS
EOF
}

# ---- Arguments ----

ACTION=setup
SCHOOL=''
URL=''
USERNAME=''
TIMEZONE=''
DOMAIN=''
SIGN_IN=1
START=1

need_value() {
  [ "$2" -ge 2 ] || fail "$1 needs a value (see --help)"
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --show-token) ACTION=show-token ;;
    --new-token) ACTION=new-token ;;
    --disconnect-apps) ACTION=disconnect-apps ;;
    --username) need_value "$1" $#; USERNAME=$2; shift ;;
    --timezone) need_value "$1" $#; TIMEZONE=$2; shift ;;
    --domain) need_value "$1" $#; DOMAIN=$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]'); shift ;;
    --url) need_value "$1" $#; URL=$2; shift ;;
    --no-sign-in) SIGN_IN=0 ;;
    --no-start) START=0 ;;
    --*=*) fail "write $1 as two words, such as --username alice (see --help)" ;;
    --[a-z]*)
      [ -z "$SCHOOL" ] || fail "give one school, not --$SCHOOL and $1"
      SCHOOL=${1#--}
      ;;
    *) fail "unknown argument: $1 (see --help)" ;;
  esac
  shift
done

[ -z "$SCHOOL" ] || [ -z "$URL" ] || fail "give a school flag or --url, not both"
if [ -n "$DOMAIN" ]; then
  printf '%s' "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' \
    || fail "--domain takes a domain name only, such as mcp.example.com (no https://, no path)"
fi
if [ -n "$TIMEZONE" ]; then
  printf '%s' "$TIMEZONE" | grep -Eq '^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)*$' \
    || fail "--timezone takes a name such as Europe/Amsterdam or America/New_York"
  if [ -d /usr/share/zoneinfo ] && [ ! -f "/usr/share/zoneinfo/$TIMEZONE" ]; then
    fail "unknown time zone $TIMEZONE. Names: https://en.wikipedia.org/wiki/List_of_tz_database_time_zones"
  fi
fi

# ---- Helpers ----

random_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    echo
  fi
}

# Create a secret once and never replace it: a new keyring password would lock
# away the saved password and session. Readable by the container's user, which
# is not your login; the folder's mode keeps other people on this server out.
ensure_secret() {
  file="secrets/$1"
  if [ -s "$file" ]; then
    say "  ✓ secrets/$1 kept"
  else
    random_secret >"$file"
    say "  ✓ secrets/$1 created"
  fi
  chmod 644 "$file"
}

env_value() {
  [ -f .env ] || return 0
  sed -n "s/^$1=//p" .env | tail -n 1
}

set_env() {
  touch .env
  if grep -q "^$1=" .env; then
    tmp=$(mktemp)
    grep -v "^$1=" .env >"$tmp" || true
    printf '%s=%s\n' "$1" "$2" >>"$tmp"
    cat "$tmp" >.env
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >>.env
  fi
}

check_docker() {
  command -v docker >/dev/null 2>&1 \
    || fail "Docker is not installed. Install Docker Engine: https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 \
    || fail "the Docker Compose plugin is missing. Install docker-compose-plugin: https://docs.docker.com/compose/install/linux/"
  docker info >/dev/null 2>&1 \
    || fail "cannot reach Docker. Add yourself to the docker group (sudo usermod -aG docker \$USER), log out and in again, then rerun this."
}

# Ready when the server answers its own port inside the container: 401 means
# it is up and wants a token.
wait_ready() {
  tries=0
  restarts=0
  while [ "$tries" -lt 90 ]; do
    if docker compose exec -T brightspace node -e \
      "fetch('http://127.0.0.1:18765/mcp',{method:'POST'}).then(r=>process.exit(r.status===401?0:1),()=>process.exit(1))" \
      >/dev/null 2>&1; then
      return 0
    fi
    state=$(docker compose ps -a --format '{{.State}}' brightspace 2>/dev/null || true)
    case "$state" in
      restarting | exited)
        restarts=$((restarts + 1))
        if [ "$restarts" -ge 3 ]; then
          docker compose logs --tail 5 brightspace >&2 || true
          fail "the server stops right after starting. Its last log lines are above; docs/docker.md#if-something-goes-wrong explains them."
        fi
        ;;
    esac
    tries=$((tries + 1))
    sleep 2
  done
  fail "the server did not start within 3 minutes. See: docker compose logs brightspace"
}

# Building the image compiles TypeScript, which takes about 300 MB on its own.
# Why: on a 1 GB VM with no swap (2026-12-17) a build left 33 MB free, one
# step from the kernel killing it or the running server.
check_memory() {
  [ -r /proc/meminfo ] || return 0
  mem=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  swap=$(awk '/^SwapTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  if [ "$mem" -ge 1500 ] || [ "$swap" -ge 512 ]; then return 0; fi
  say "  ! This server has $mem MB of memory and no swap, so building the image can run out of memory."
  if [ -t 0 ] && [ -t 1 ] && command -v sudo >/dev/null 2>&1; then
    printf '    Add a 1 GB swap file now? It uses 1 GB of disk and asks for your sudo password. [Y/n] '
    read -r answer
    case "$answer" in
      [nN]*) say "    Continuing without swap." ;;
      *) add_swap ;;
    esac
  else
    say "    Add a 1 GB swap file first (docs/docker.md#what-you-need), then run this again:"
    say "      sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile"
    say "      echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab"
    say "    Continuing without swap."
  fi
}

add_swap() {
  [ ! -e /swapfile ] || fail "/swapfile already exists but is not in use. Turn it on with: sudo swapon /swapfile"
  sudo fallocate -l 1G /swapfile 2>/dev/null || sudo dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  say "  ✓ 1 GB swap file added, and turned on at every boot"
}

restart_server() {
  docker compose restart brightspace >/dev/null 2>&1
  wait_ready
}

require_setup() {
  [ -s secrets/http_token ] || fail "there is no server here yet. Set it up first: sh docker/setup.sh --help"
}

# ---- Token commands ----

case "$ACTION" in
  show-token)
    require_setup
    if [ ! -t 1 ]; then
      fail "the token is shown only in a terminal, so it never ends up in an AI chat or a log file. Run this yourself, in your own SSH session: sh docker/setup.sh --show-token"
    fi
    cat secrets/http_token
    exit 0
    ;;
  new-token)
    require_setup
    check_docker
    # Written in place: Docker serves the file to the container as it is, and
    # a replaced file would not be seen until the container is recreated.
    random_secret >secrets/http_token
    chmod 644 secrets/http_token
    restart_server
    say "New token saved, and the server restarted with it."
    say "- Apps you approved over HTTPS stay connected."
    say "- Anything that sends the token itself (an SSH tunnel setup, Claude Code's --header) needs the new one:"
    say "  sh docker/setup.sh --show-token"
    say "- If the old token may have leaked, also run: sh docker/setup.sh --disconnect-apps"
    exit 0
    ;;
  disconnect-apps)
    require_setup
    check_docker
    docker compose stop brightspace >/dev/null 2>&1
    docker compose run --rm --no-deps -T --entrypoint rm brightspace -f /data/.brightspace-mcp/http-oauth.json >/dev/null 2>&1
    docker compose up -d brightspace >/dev/null 2>&1
    wait_ready
    say "Every app approved over HTTPS is signed out. Each must be connected and approved again."
    exit 0
    ;;
esac

# ---- Setup ----

say ""
say "Brightspace MCP Server — Docker setup"
say ""

[ -f compose.yaml ] || fail "compose.yaml is missing next to the docker folder. Run this from a full copy of the repository."

mkdir -p secrets
chmod 700 secrets
ensure_secret http_token
ensure_secret keyring_password

if [ -n "$TIMEZONE" ]; then
  set_env TZ "$TIMEZONE"
elif [ -z "$(env_value TZ)" ]; then
  set_env TZ UTC
  say "  ! Times will be in UTC. Pass --timezone Europe/Amsterdam (your own) so \"due tomorrow\" means your tomorrow."
fi
say "  ✓ time zone $(env_value TZ)"

if [ -n "$DOMAIN" ]; then
  set_env MCP_DOMAIN "$DOMAIN"
  set_env COMPOSE_FILE compose.yaml:compose.https.yaml
fi
if [ -n "$(env_value MCP_DOMAIN)" ]; then
  say "  ✓ HTTPS at https://$(env_value MCP_DOMAIN)/mcp"
  if command -v getent >/dev/null 2>&1 && ! getent hosts "$(env_value MCP_DOMAIN)" >/dev/null 2>&1; then
    say "  ! $(env_value MCP_DOMAIN) does not resolve yet. Add its DNS record (docs/docker.md#phone-web-and-cloud-apps-https); HTTPS starts working once it does."
  fi
fi

if [ "$START" -eq 0 ]; then
  say ""
  say "Secrets and settings are ready. Nothing was started (--no-start)."
  exit 0
fi

check_docker
check_memory
say ""
say "Building and starting the server. The first build takes a few minutes on a small server..."
build_log=$(mktemp)
if ! docker compose up -d --build --quiet-pull >"$build_log" 2>&1; then
  tail -n 25 "$build_log" >&2
  rm -f "$build_log"
  fail "building or starting the server failed; the last lines are above."
fi
rm -f "$build_log"
wait_ready
say "  ✓ server running"

# School and username, saved inside the container.
has_config=0
if docker compose exec -T brightspace test -s /data/.brightspace-mcp/config.json 2>/dev/null; then has_config=1; fi
if [ -n "$SCHOOL$URL$USERNAME" ] || [ "$has_config" -eq 0 ]; then
  [ -n "$SCHOOL$URL" ] || [ "$has_config" -eq 1 ] \
    || fail "give your school: its flag (such as --tudelft, list in README.md) or --url https://<the address you open to see your courses>"
  set -- setup --prepare --no-browser-install --json
  [ -z "$SCHOOL" ] || set -- "$@" "--$SCHOOL"
  [ -z "$URL" ] || set -- "$@" --url "$URL"
  [ -z "$USERNAME" ] || set -- "$@" --username "$USERNAME"
else
  set -- setup --prepare --no-browser-install --json
fi
errors=$(mktemp)
result=$(docker compose exec -T brightspace brightspace-mcp-server "$@" 2>"$errors" || true)
state=$(printf '%s\n' "$result" | sed -n 's/^  "state": "\([a-z_]*\)".*/\1/p')
case "$state" in
  ready_for_sign_in | signed_in) say "  ✓ school and username saved" ;;
  *)
    grep -E '^  [✓✗!] ' "$errors" | grep -v 'AI app' >&2 || true
    rm -f "$errors"
    fail "the school could not be saved (state: ${state:-unknown}). Fix the ✗ lines above and run this again."
    ;;
esac
rm -f "$errors"

# Sign-in is the person's: it asks for their password and their phone.
signed_in=0
[ "$state" != signed_in ] || signed_in=1
if [ "$signed_in" -eq 0 ] && [ "$SIGN_IN" -eq 1 ] && [ -t 0 ] && [ -t 1 ]; then
  say ""
  say "Now sign in. Type your password when asked (it shows as asterisks) and approve on your phone if asked."
  if docker compose exec brightspace brightspace-mcp-server setup --sign-in; then
    signed_in=1
  else
    fail "sign-in did not finish. Run this again to retry, or see docs/troubleshooting.md."
  fi
fi
restart_server

say ""
if [ "$signed_in" -eq 1 ]; then
  say "Done. The server is running and signed in."
else
  say "Almost done. The last step is for you (not an AI agent), in your own terminal on this server:"
  say ""
  say "  cd $ROOT && sh docker/setup.sh"
  say ""
  say "It asks for your password and confirms on your phone, then restarts the server."
fi
say ""
say "Connect your AI apps (docs/docker.md#connect-your-ai-app):"
say "  From your computer, through an SSH tunnel:  http://127.0.0.1:18765/mcp"
if [ -n "$(env_value MCP_DOMAIN)" ]; then
  say "  Phone and cloud apps (OAuth):              https://$(env_value MCP_DOMAIN)/mcp"
fi
say ""
say "Your token is in secrets/http_token. To see it, run in your own terminal:"
say "  sh docker/setup.sh --show-token"
say "Never paste it into an AI chat. Back up the secrets folder: without"
say "secrets/keyring_password the saved sign-in cannot be read."
