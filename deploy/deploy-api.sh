#!/usr/bin/env bash
# Deploy command for api.codeloops.ai. Installed on the API host as
# ~/.local/bin/codeloops-deploy-api and pinned as the forced command of the
# deploy SSH key, so that key can run nothing else. GitHub Actions
# (.github/workflows/deploy-api.yml) runs:
#
#   ssh <host> deploy <inputs> < bundle.tar.gz
#
# The bundle holds `codeloops` (linux-x64) and `deploy-api.sh`. <inputs> is a
# sha256 of the build inputs; when it matches the live deploy, nothing
# happens. Otherwise: smoke test the new binary on a spare port with an empty
# data dir, swap it in, restart codeloops-server, and require a healthy
# /health with the new version. If the live check fails, put the previous
# binary back and restart again. Never reads or writes the data dir.
#
# Exit codes: 0 deployed or already live, 1 deploy failed (live binary
# unchanged or rolled back), 2 rollback failed too, 64 bad command.
set -euo pipefail

state="${CODELOOPS_DEPLOY_STATE:-$HOME/.local/state/codeloops-deploy}"
bin="${CODELOOPS_DEPLOY_BIN:-$HOME/.local/bin/codeloops}"
self="${CODELOOPS_DEPLOY_SELF:-$HOME/.local/bin/codeloops-deploy-api}"
unit="${CODELOOPS_DEPLOY_UNIT:-codeloops-server.service}"
health_url="${CODELOOPS_DEPLOY_HEALTH_URL:-http://127.0.0.1:4777/health}"
smoke_port="${CODELOOPS_DEPLOY_SMOKE_PORT:-47780}"
wait_secs="${CODELOOPS_DEPLOY_WAIT:-30}"
settle_secs="${CODELOOPS_DEPLOY_SETTLE:-5}"
max_bytes="${CODELOOPS_DEPLOY_MAX_BYTES:-268435456}"
read -r -a systemctl <<<"${CODELOOPS_DEPLOY_SYSTEMCTL:-systemctl --user}"

log() { echo "codeloops-deploy: $*" >&2; }

# sshd puts the client's requested command in SSH_ORIGINAL_COMMAND. Run by
# hand, the arguments are used instead. Accept exactly `deploy <sha256>`.
read -r verb inputs extra <<<"${SSH_ORIGINAL_COMMAND-$*}" || true
if [ "${verb:-}" != deploy ] || [ -n "${extra:-}" ] || ! [[ "${inputs:-}" =~ ^[0-9a-f]{64}$ ]]; then
  log "usage: deploy <sha256 of build inputs>  (bundle.tar.gz on stdin)"
  exit 64
fi

mkdir -p "$state"
chmod 700 "$state"
exec 9>"$state/lock"
if ! flock -w 600 9; then
  log "another deploy is still running"
  exit 1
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

live_version="$("$bin" --version 2>/dev/null || echo unknown)"
if [ "$inputs" = "$(cat "$state/deployed" 2>/dev/null || true)" ] && healthy "$health_url" "$live_version"; then
  log "build inputs $inputs are already live ($live_version); nothing to deploy"
  exit 0
fi

build="$state/incoming"
rm -rf "$build"
mkdir -p "$build"
# Only the two expected members are extracted. head caps the upload; a cut
# off or corrupt stream fails here, before anything else runs.
if ! head -c "$max_bytes" | tar -xzf - -C "$build" --no-same-owner --no-same-permissions codeloops deploy-api.sh; then
  log "could not read the bundle from stdin"
  exit 1
fi
chmod 755 "$build/codeloops"
version="$("$build/codeloops" --version)" || {
  log "new binary does not run"
  exit 1
}

# Smoke test: the new binary must serve /health on a spare port with an empty data dir.
smoke_data="$(mktemp -d)"
"$build/codeloops" serve --host 127.0.0.1 --port "$smoke_port" --data "$smoke_data" >/dev/null 2>&1 9>&- &
smoke_pid=$!
smoke_ok=0
wait_healthy "http://127.0.0.1:$smoke_port/health" "$version" && smoke_ok=1
kill "$smoke_pid" 2>/dev/null || true
wait "$smoke_pid" 2>/dev/null || true
rm -rf "$smoke_data"
if [ "$smoke_ok" != 1 ]; then
  log "smoke test: new binary did not serve /health on port $smoke_port; live binary untouched"
  exit 1
fi

if [ ! -x "$bin" ]; then
  log "no live binary at $bin to roll back to; run deploy/install-server.sh first"
  exit 1
fi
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

log "deploying $inputs ($live_version -> $version)"
swap_in "$build/codeloops"
"${systemctl[@]}" restart "$unit" || true
if live_up "$version"; then
  echo "$inputs" >"$state/deployed"
  # Replace this script for the next deploy. mv swaps the inode, so the copy
  # bash is reading now is not changed under it.
  if ! cmp -s "$build/deploy-api.sh" "$self"; then
    install -m 755 "$build/deploy-api.sh" "$self.new"
    mv -f "$self.new" "$self"
    log "updated $self"
  fi
  rm -rf "$build"
  log "deployed $version ($inputs)"
  exit 0
fi

log "new binary is not healthy on $health_url; rolling back to $live_version"
swap_in "$state/rollback"
"${systemctl[@]}" restart "$unit" || true
if live_up "$live_version"; then
  log "rolled back to $live_version"
  exit 1
fi
log "ROLLBACK FAILED: $unit is not healthy. See: journalctl --user -u $unit"
exit 2
