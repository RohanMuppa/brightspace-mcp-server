#!/usr/bin/env bash
# Waits until the npm registry serves both the metadata of one exact version and
# a 200 from that version's tarball URL. npm can report a version minutes before
# its tarball can be downloaded (see docs/internals/releasing.md).
#
#   wait-for-npm.sh <package> <version>
#
# Exits 0 once both hold, 1 when they never do. It prints progress only: the
# caller owns the error message, because what a timeout means differs per job.
set -uo pipefail

NAME=$1
VERSION=$2
ATTEMPTS=${NPM_WAIT_ATTEMPTS:-180}
INTERVAL=${NPM_WAIT_INTERVAL:-5}
URL="https://registry.npmjs.org/${NAME}/${VERSION}"

status_of() {
  curl -sSL --max-time 120 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true
}

for i in $(seq 1 "$ATTEMPTS"); do
  TARBALL=$(curl -sS --max-time 30 "$URL" 2>/dev/null | jq -r '.dist.tarball // empty' 2>/dev/null || true)
  if [ -z "$TARBALL" ]; then
    echo "attempt $i of $ATTEMPTS: npm has no metadata for $NAME@$VERSION yet"
  else
    # npm's cache repeats a 404 for 5 minutes, so one look a moment too early
    # made a release wait that long. A query it has not seen goes past the
    # cache. The plain URL, the one people download, is asked only after that.
    CODE=$(status_of "$TARBALL?$(date +%s)-$i")
    if [ "$CODE" = "200" ]; then CODE=$(status_of "$TARBALL"); fi
    if [ "$CODE" = "200" ]; then
      echo "npm serves $NAME@$VERSION and its tarball ($TARBALL)"
      exit 0
    fi
    echo "attempt $i of $ATTEMPTS: metadata is there but the tarball answered ${CODE:-no response}"
  fi
  if [ "$i" -lt "$ATTEMPTS" ]; then sleep "$INTERVAL"; fi
done
exit 1
