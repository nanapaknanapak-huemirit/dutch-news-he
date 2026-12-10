#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

export TZ="${TZ:-Europe/Amsterdam}"
TODAY="$(date +%F)"
LOCK_DIR="$DIR/data/.lock"
NET_ATTEMPTS="${UPDATE_NET_ATTEMPTS:-20}"

log() { printf '%s update.sh: %s\n' "$(date -Is)" "$*"; }

# Success when today's edition has been built with audio.
built_today() {
  node -e '
    const fs = require("fs");
    const today = process.argv[1];
    let status;
    try { status = JSON.parse(fs.readFileSync("data/status.json", "utf8")); } catch { process.exit(1); }
    const dateOf = (iso) => iso
      ? new Intl.DateTimeFormat("en-CA", {
          timeZone: "Europe/Amsterdam",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(iso))
      : "";
    const done = status.edition === today
      && dateOf(status.lastSuccess) === today
      && status.audio?.bulletin === true;
    process.exit(done ? 0 : 1);
  ' "$TODAY"
}

# Success when today's edition has been pushed to gh-pages.
deployed_today() {
  node -e '
    const fs = require("fs");
    const today = process.argv[1];
    let deploy;
    try { deploy = JSON.parse(fs.readFileSync("data/deploy.json", "utf8")); } catch { process.exit(1); }
    process.exit(deploy.edition === today ? 0 : 1);
  ' "$TODAY"
}

online() {
  nm-online -q -t 5 >/dev/null 2>&1 || return 1
  curl -fsS -o /dev/null --max-time 8 https://feeds.nos.nl/nosnieuwsalgemeen || return 1
}

wait_for_network() {
  online && return 0
  log "waiting for network before building"
  for attempt in $(seq 1 "$NET_ATTEMPTS"); do
    sleep 20
    if online; then
      log "network is up (attempt $attempt)"
      return 0
    fi
  done
  log "network still unavailable after $NET_ATTEMPTS attempts; leaving a later retry slot to try again"
  return 1
}

build_edition() {
  local delay=60
  local status
  for attempt in 1 2 3; do
    log "building edition $TODAY (attempt $attempt/3)"
    set +e
    node scripts/build.mjs
    status=$?
    set -e
    if [ "$status" -eq 0 ]; then
      log "build succeeded"
      return 0
    fi
    if [ -d "$LOCK_DIR" ]; then
      log "build skipped because another update holds the lock"
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      log "build failed (exit $status); retrying in ${delay}s"
      sleep "$delay"
      delay=$((delay * 3))
    fi
  done
  log "build failed after 3 attempts"
  return 1
}

deploy_edition() {
  log "deploying edition $TODAY"
  if toolbox run -c fedora-toolbox-44 "$DIR/scripts/deploy-pages.sh"; then
    log "deploy succeeded"
    return 0
  fi
  log "deploy failed"
  return 1
}

if built_today && deployed_today; then
  log "edition $TODAY is already built and deployed; nothing to do"
  exit 0
fi

if [ -d "$LOCK_DIR" ]; then
  log "another build holds the lock; deferring to it"
  exit 0
fi

if ! built_today; then
  wait_for_network || exit 1
  build_edition || exit 1
  if ! built_today; then
    log "build finished but edition $TODAY is not fresh; not deploying"
    exit 1
  fi
fi

deploy_edition
