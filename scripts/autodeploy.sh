#!/usr/bin/env bash
# Unattended deploy, run by the milaclone-deploy systemd timer.
#
#   scripts/autodeploy.sh
#
# Cheap enough to run every few minutes. Each run asks origin for main's commit
# (one `git ls-remote`, no fetch) and then:
#   - lookup fails: logs it and exits nonzero, leaving the markers alone.
#   - main is the deployed commit (.deployed): probes the app once on
#     localhost; healthy exits silently, unhealthy redeploys to recover.
#   - main is a commit that already failed (.autodeploy-failed): exits silently
#     until a newer commit lands, so a broken build isn't rebuilt every run.
#     Run scripts/deploy.sh by hand to retry it; a successful deploy clears it.
#   - otherwise: runs scripts/deploy.sh (which backs up, rebuilds and waits for
#     the app) straight away.
#
# Optional: set AUTODEPLOY_NOTIFY_URL (in .env.autodeploy, read by the systemd
# unit) to a webhook, e.g. Home Assistant's, to get a JSON POST after each
# deploy or failure: {"status":"deployed"|"failed","commit":"<sha>","host":"<name>"}.
set -euo pipefail

cd "$(dirname "$0")/.."

FAILED=.autodeploy-failed
HEALTH_URL=http://127.0.0.1:8182/api/health

# Never two timer runs at once (a slow build could overlap the next tick).
exec 9>.autodeploy.lock
if ! flock -n 9; then
  echo "Another auto-deploy is still running; skipping this run."
  exit 0
fi

notify() {
  [[ -n "${AUTODEPLOY_NOTIFY_URL:-}" ]] || return 0
  local body
  body=$(printf '{"status":"%s","commit":"%s","host":"%s"}' "$1" "$2" "$(hostname)")
  curl -fsS -m 10 -o /dev/null -H 'Content-Type: application/json' -d "$body" "$AUTODEPLOY_NOTIFY_URL" ||
    echo "warning: deploy notification to AUTODEPLOY_NOTIFY_URL failed" >&2
}

# The cheap check: main's commit on origin, without fetching it.
REMOTE=$(git ls-remote --exit-code origin refs/heads/main) || {
  status=$?
  echo "error: could not read main from origin (git ls-remote exit $status); will retry next run." >&2
  exit "$status"
}
REMOTE=${REMOTE%%[[:space:]]*}
DEPLOYED=$(cat .deployed 2>/dev/null || true)

if [[ "$REMOTE" == "$DEPLOYED" ]]; then
  # A manual scripts/deploy.sh may have deployed the failed commit since.
  rm -f "$FAILED"
  if curl -fs -m 10 -o /dev/null "$HEALTH_URL"; then
    exit 0
  fi
  echo "==> ${REMOTE:0:7} is deployed but the app is not answering on $HEALTH_URL; redeploying"
elif [[ -f "$FAILED" && "$(cat "$FAILED")" == "$REMOTE" ]]; then
  exit 0
fi

# Deploying. main may have moved since the lookup; deploy what the fetch finds.
git fetch --quiet origin main
TARGET=$(git rev-parse origin/main)

if [[ -f "$FAILED" && "$DEPLOYED" == "$TARGET" ]]; then
  rm -f "$FAILED"
fi
if [[ -f "$FAILED" && "$(cat "$FAILED")" == "$TARGET" ]]; then
  echo "origin/main ${TARGET:0:7} failed to deploy earlier; waiting for a newer commit."
  echo "Fix it and push, or run scripts/deploy.sh by hand to retry this one."
  exit 0
fi

if scripts/deploy.sh; then
  rm -f "$FAILED"
  AFTER=$(cat .deployed 2>/dev/null || true)
  if [[ -n "$AFTER" && "$AFTER" != "$DEPLOYED" ]]; then
    notify deployed "$AFTER"
  fi
else
  status=$?
  # deploy.sh fetched again, so record the commit it actually tried.
  TRIED=$(git rev-parse origin/main)
  echo "$TRIED" >"$FAILED"
  echo "error: deploy of ${TRIED:0:7} failed; it will be skipped until a newer commit lands." >&2
  notify failed "$TRIED"
  exit "$status"
fi
