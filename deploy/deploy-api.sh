#!/usr/bin/env bash
# Pull-based redeploy for api.codeloops.ai. Run by codeloops-deploy.timer.
#
# Each run: fetch main. If it has a new commit that touches the server build
# and the CI workflow passed for it, build that commit in a scratch dir, smoke
# test the binary on a spare port with an empty data dir, swap it in, restart
# codeloops-server, and check /health. If the live check fails, put the
# previous binary back and restart again. Never reads or writes the data dir.
#
# Exit codes: 0 deployed or nothing to do, 1 deploy failed (rolled back or
# main is a known-bad commit), 2 rollback failed too.
set -euo pipefail

repo_url="${CODELOOPS_DEPLOY_REPO:-https://github.com/silvabyte/codeloops.git}"
gh_repo="${CODELOOPS_DEPLOY_GH_REPO:-silvabyte/codeloops}"
gh_api="${CODELOOPS_DEPLOY_GH_API:-https://api.github.com}"
branch="${CODELOOPS_DEPLOY_BRANCH:-main}"
ci="${CODELOOPS_DEPLOY_CI:-github}"
ci_workflow="${CODELOOPS_DEPLOY_CI_WORKFLOW:-CI}"
state="${CODELOOPS_DEPLOY_STATE:-$HOME/.local/state/codeloops-deploy}"
bin="${CODELOOPS_DEPLOY_BIN:-$HOME/.local/bin/codeloops}"
self="${CODELOOPS_DEPLOY_SELF:-$HOME/.local/bin/codeloops-deploy-api}"
unit="${CODELOOPS_DEPLOY_UNIT:-codeloops-server.service}"
health_url="${CODELOOPS_DEPLOY_HEALTH_URL:-http://127.0.0.1:4777/health}"
smoke_port="${CODELOOPS_DEPLOY_SMOKE_PORT:-47780}"
wait_secs="${CODELOOPS_DEPLOY_WAIT:-30}"
settle_secs="${CODELOOPS_DEPLOY_SETTLE:-5}"
build_cmd="${CODELOOPS_DEPLOY_BUILD:-bun install --frozen-lockfile --ignore-scripts && bun run build}"
# Git variables from a calling hook (GIT_DIR, GIT_INDEX_FILE, ...) would point
# every git command below at the caller's repo.
unset "${!GIT_@}"
read -r -a systemctl <<<"${CODELOOPS_DEPLOY_SYSTEMCTL:-systemctl --user}"

# A commit redeploys the API only when it changes what goes into the binary.
relevant=(packages/api packages/cli packages/client packages/server
  package.json bun.lock tsconfig.json deploy/deploy-api.sh)

log() { echo "codeloops-deploy: $*" >&2; }

mkdir -p "$state/releases"
chmod 700 "$state"
exec 9>"$state/lock"
if ! flock -n 9; then
  log "another deploy is running"
  exit 0
fi

git_dir="$state/repo.git"
[ -d "$git_dir" ] || git init --quiet --bare "$git_dir"
if ! git --git-dir="$git_dir" fetch --quiet --no-tags "$repo_url" "+refs/heads/$branch:refs/heads/$branch"; then
  log "could not fetch $branch from $repo_url"
  exit 1
fi
target="$(git --git-dir="$git_dir" rev-parse "refs/heads/$branch")"
deployed="$(cat "$state/deployed" 2>/dev/null || true)"
failed="$(cat "$state/failed" 2>/dev/null || true)"

[ "$target" = "$deployed" ] && exit 0
if [ "$target" = "$failed" ]; then
  log "$branch is still at $target, which failed to deploy; waiting for a new commit"
  exit 1
fi

# True when commit $1 is known and builds from the same inputs as $target.
same_build() {
  [ -n "$1" ] && git --git-dir="$git_dir" cat-file -e "$1^{commit}" 2>/dev/null &&
    git --git-dir="$git_dir" diff --quiet "$1" "$target" -- "${relevant[@]}"
}

# Same build inputs as the live binary: record the commit without a restart.
if same_build "$deployed"; then
  echo "$target" >"$state/deployed"
  log "$target has no server changes since $deployed; nothing to deploy"
  exit 0
fi

# Same build inputs as the last failed commit: do not restart the API to fail again.
if same_build "$failed"; then
  echo "$target" >"$state/failed"
  log "$target has no server changes since failed commit $failed; waiting for a fix"
  exit 1
fi

# GITHUB_TOKEN is optional (the repo is public). curl reads the header from a
# file descriptor so the token never shows up in the process list.
ci_status() {
  local auth=()
  [ -z "${GITHUB_TOKEN:-}" ] || auth=(-H @/dev/fd/3)
  curl -fsS --max-time 15 -H "Accept: application/vnd.github+json" "${auth[@]}" \
    "$gh_api/repos/$gh_repo/actions/runs?head_sha=$target&event=push&per_page=50" \
    3< <(printf 'Authorization: Bearer %s\n' "${GITHUB_TOKEN:-}") |
    jq -r --arg name "$ci_workflow" \
      '[.workflow_runs[] | select(.name == $name)] | sort_by(.run_attempt) | last
       | if . == null then "missing" elif .status != "completed" then "pending" else .conclusion end'
}

if [ "$ci" = "github" ]; then
  status="$(ci_status)" || { log "could not read CI status for $target; will retry"; exit 0; }
  case "$status" in
    success) ;;
    missing | pending)
      log "CI for $target is $status; will retry"
      exit 0
      ;;
    *)
      log "CI for $target concluded $status; not deploying"
      exit 0
      ;;
  esac
fi

# Healthy means /health answers ok with the expected version.
healthy() {
  curl -fsS --max-time 2 "$1" 2>/dev/null | jq -e --arg v "$2" '.ok == true and .version == $v' >/dev/null 2>&1
}

wait_healthy() {
  local url="$1" version="$2" deadline=$((SECONDS + wait_secs))
  until healthy "$url" "$version"; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}

fail() {
  echo "$target" >"$state/failed"
  log "deploy of $target failed: $*"
  exit 1
}

build="$state/build"
rm -rf "$build"
mkdir -p "$build"
git --git-dir="$git_dir" archive "$target" | tar -x -C "$build"
log "building $target"
(cd "$build" && bash -c "$build_cmd") >&2 || fail "build failed"
[ -x "$build/dist/codeloops" ] || fail "build produced no dist/codeloops"

release="$state/releases/$target"
mkdir -p "$release"
install -m 755 "$build/dist/codeloops" "$release/codeloops"
version="$("$release/codeloops" --version)" || fail "new binary does not run"

# Smoke test: the new binary must serve /health on a spare port with an empty data dir.
smoke_data="$(mktemp -d)"
"$release/codeloops" serve --host 127.0.0.1 --port "$smoke_port" --data "$smoke_data" >/dev/null 2>&1 9>&- &
smoke_pid=$!
smoke_ok=0
wait_healthy "http://127.0.0.1:$smoke_port/health" "$version" && smoke_ok=1
kill "$smoke_pid" 2>/dev/null || true
wait "$smoke_pid" 2>/dev/null || true
rm -rf "$smoke_data"
[ "$smoke_ok" = 1 ] || fail "smoke test: new binary did not serve /health on port $smoke_port"

[ -x "$bin" ] || fail "no live binary at $bin to roll back to; run deploy/install-server.sh first"
previous_version="$("$bin" --version 2>/dev/null || echo unknown)"
cp -p "$bin" "$state/rollback.new"
mv -f "$state/rollback.new" "$state/rollback"

swap_in() {
  install -m 755 "$1" "$bin.new"
  mv -f "$bin.new" "$bin"
}

# Up means healthy now and still healthy, and the unit active, after the settle time.
live_up() {
  wait_healthy "$health_url" "$1" || return 1
  sleep "$settle_secs"
  "${systemctl[@]}" is-active --quiet "$unit" && healthy "$health_url" "$1"
}

log "deploying $target ($previous_version -> $version)"
swap_in "$release/codeloops"
"${systemctl[@]}" restart "$unit" || true
if live_up "$version"; then
  echo "$target" >"$state/deployed"
  rm -f "$state/failed"
  if [ -f "$build/deploy/deploy-api.sh" ] && ! cmp -s "$build/deploy/deploy-api.sh" "$self"; then
    install -m 755 "$build/deploy/deploy-api.sh" "$self.new"
    mv -f "$self.new" "$self"
    log "updated $self"
  fi
  # Keep the three newest builds for manual rollback.
  find "$state/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | tail -n +4 |
    cut -d' ' -f2- | xargs -r rm -rf
  rm -rf "$build"
  log "deployed $target ($version)"
  exit 0
fi

log "$target is not healthy on $health_url; rolling back to $previous_version"
swap_in "$state/rollback"
"${systemctl[@]}" restart "$unit" || true
echo "$target" >"$state/failed"
if live_up "$previous_version"; then
  log "rolled back to $previous_version; $target is marked failed"
  exit 1
fi
log "ROLLBACK FAILED: $unit is not healthy. See: journalctl --user -u $unit"
exit 2
