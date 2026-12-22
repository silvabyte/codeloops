#!/usr/bin/env bash
# Build the codeloops binary, install it to ~/.local/bin, and (re)start the
# codeloops-server systemd user unit. Safe to rerun after every pull.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="$HOME/.local/bin"
data="$HOME/.local/share/codeloops"
units="$HOME/.config/systemd/user"

cd "$repo"
bun install --frozen-lockfile
bun run build
mkdir -p "$bin" "$data" "$units"
chmod 700 "$data"
install -m 755 dist/codeloops "$bin/codeloops.new"
mv "$bin/codeloops.new" "$bin/codeloops"
install -m 644 deploy/codeloops-server.service "$units/codeloops-server.service"
# The unit sees $HOME read-only, so create the server key (mode 0600) here.
"$bin/codeloops" admin server-key --data "$data" >/dev/null

systemctl --user daemon-reload
systemctl --user enable codeloops-server.service
systemctl --user restart codeloops-server.service

for _ in $(seq 1 20); do
  if curl -fs http://127.0.0.1:4777/health; then
    echo
    exit 0
  fi
  sleep 0.5
done
echo "codeloops-server did not answer /health; see: journalctl --user -u codeloops-server" >&2
exit 1
