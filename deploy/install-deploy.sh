#!/usr/bin/env bash
# Install and start automatic redeploys of codeloops-server from main.
# Run once on the API host after deploy/install-server.sh. It does not restart
# codeloops-server: it records the commit given (default: origin/main) as the
# one already live, so only later commits deploy.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="$HOME/.local/bin"
state="$HOME/.local/state/codeloops-deploy"
units="$HOME/.config/systemd/user"
live="${1:-$(git -C "$repo" rev-parse origin/main)}"

mkdir -p "$bin" "$state" "$units"
chmod 700 "$state"
install -m 755 "$repo/deploy/deploy-api.sh" "$bin/codeloops-deploy-api"
install -m 644 "$repo/deploy/codeloops-deploy.service" "$repo/deploy/codeloops-deploy.timer" "$units/"
[ -f "$state/deployed" ] || echo "$live" >"$state/deployed"
echo "live commit recorded as $(cat "$state/deployed")"

systemctl --user daemon-reload
systemctl --user enable --now codeloops-deploy.timer
systemctl --user list-timers codeloops-deploy.timer
