# Deploy

Production layout for codeloops.ai:

| Host | What serves it |
| --- | --- |
| `https://codeloops.ai` | Landing page (`packages/web/dist`) on Cloudflare Pages. |
| `https://api.codeloops.ai` | `codeloops serve` on a home server, reached through its own Cloudflare tunnel. |

The files live in [`deploy/`](../deploy).

## API server

`codeloops-server` is a systemd user unit. It runs the compiled binary from
`~/.local/bin/codeloops`, bound to `127.0.0.1:4777` with `Restart=always`.

| Setting | Value |
| --- | --- |
| Data | `~/.local/share/codeloops` (mode 0700, append-only NDJSON) |
| Signup | `open`: anyone can create a new tenant. Joining an existing tenant needs an invite. |
| Secrets | None. API keys are stored as Ed25519 public keys, so the data directory is the only thing to back up. See [request signing](ARCHITECTURE.md#request-signing). |
| Rate limits | On. Per client IP from `cf-connecting-ip`, trusted because cloudflared connects over loopback. See [architecture](ARCHITECTURE.md#rate-limits). |
| CORS | Off. The landing page never calls the API, and CLI or server-side agents do not need it. |
| Health | `GET /health` returns `{"ok":true,"version":"...","signup":"open"}` |

Install or upgrade (builds, installs the binary and unit, enables and restarts it):

```sh
git pull && deploy/install-server.sh
```

The user needs lingering so the unit runs without a login session:
`loginctl enable-linger "$USER"`.

```sh
systemctl --user status codeloops-server
journalctl --user -u codeloops-server -f
curl -s http://127.0.0.1:4777/health
```

Debug logging and tracing a CLI run through the server: see [debugging](DEBUGGING.md).

### Automatic redeploys

`codeloops-deploy.timer` checks `main` every two minutes and redeploys the
server when a new commit changes the binary. The host pulls; GitHub never
connects to it, and no secrets live in GitHub. The repo is public, so a
self-hosted runner with access to the live service is not used.

Each run of [`deploy-api.sh`](../deploy/deploy-api.sh):

1. Fetches `main` into `~/.local/state/codeloops-deploy/repo.git`.
2. Skips the commit if nothing under `packages/{api,cli,client,server}`,
   `package.json`, `bun.lock`, `tsconfig.json`, or `deploy/deploy-api.sh`
   changed since the live commit. It records the commit without a restart.
3. Waits until the `CI` workflow for that commit succeeded. A failed CI run is
   never deployed.
4. Builds the commit from `git archive` in a scratch dir, then starts the new
   binary on `127.0.0.1:47780` with an empty temp data dir. It must answer
   `/health`, or the live binary is never touched.
5. Copies the live binary to `rollback`, swaps the new one in with an atomic
   rename, restarts `codeloops-server`, and requires `/health` with the new
   version, still healthy after 5 seconds.
6. If that fails, it swaps `rollback` back in, restarts, and marks the commit
   failed. The unit stays failed, without retrying, until a commit that changes
   the server lands on `main`.

The deploy unit cannot write `~/.local/share/codeloops` (`ProtectHome=read-only`).
Storage is append-only NDJSON with no migrations, so rolling the binary back
is always safe for data. A successful deploy also installs the new
`deploy-api.sh` for the next run and keeps the three newest builds in
`~/.local/state/codeloops-deploy/releases/`.

Install once, after `install-server.sh`. It records `origin/main` (or the
commit you pass) as live, so it does not restart the server:

```sh
git fetch && deploy/install-deploy.sh            # or: deploy/install-deploy.sh <live-sha>
```

Rerun it after changing `codeloops-deploy.service` or `codeloops-deploy.timer`.
It keeps the recorded live commit.

```sh
systemctl --user list-timers codeloops-deploy.timer
journalctl --user -u codeloops-deploy -f
cat ~/.local/state/codeloops-deploy/deployed     # live commit
cat ~/.local/state/codeloops-deploy/failed       # last commit that failed, if any
systemctl --user start codeloops-deploy          # check now instead of waiting
```

Optional settings go in `~/.config/codeloops/deploy.env`: `GITHUB_TOKEN` (a
read-only token, only to raise the GitHub API rate limit) and any
`CODELOOPS_DEPLOY_*` variable from the top of `deploy-api.sh`. To pause
redeploys: `systemctl --user stop codeloops-deploy.timer`.

Roll back by hand to the previous binary:

```sh
install -m 755 ~/.local/state/codeloops-deploy/rollback ~/.local/bin/codeloops.new
mv -f ~/.local/bin/codeloops.new ~/.local/bin/codeloops
systemctl --user restart codeloops-server
```

## Tunnel for api.codeloops.ai

A separate, locally-managed tunnel named `codeloops-api`. It does not share
config or a service with any other tunnel on the host.

```sh
cloudflared tunnel create codeloops-api            # prints TUNNEL_ID
sed -e "s/TUNNEL_ID/<id>/g" -e "s#/home/USER#$HOME#" deploy/config-codeloops-api.yml.example \
  > ~/.cloudflared/config-codeloops-api.yml
cloudflared tunnel --config ~/.cloudflared/config-codeloops-api.yml ingress validate
install -m 644 deploy/cloudflared-codeloops-api.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now cloudflared-codeloops-api
```

### DNS

`api.codeloops.ai` needs a proxied CNAME to `<TUNNEL_ID>.cfargotunnel.com`.

`cloudflared tunnel route dns` only writes to the zone of the origin certificate
in `~/.cloudflared/cert.pem`. If that zone is not `codeloops.ai`, do not run it:
cloudflared would create the record under the wrong zone. Add the record in the
Cloudflare dashboard instead (codeloops.ai, DNS, Add record):

| Type | Name | Target | Proxy |
| --- | --- | --- | --- |
| CNAME | `api` | `<TUNNEL_ID>.cfargotunnel.com` | Proxied |

The codeloops.ai zone must be in the same Cloudflare account as the tunnel.
Then check:

```sh
curl -s https://api.codeloops.ai/health
```

## Landing page

Pushes to `main` that touch `packages/web` deploy automatically through
[`deploy-web.yml`](../.github/workflows/deploy-web.yml) (secrets
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`). To deploy by hand:

```sh
bun run web:build
bunx wrangler pages deploy packages/web/dist --project-name codeloops
```

See [packages/web](../packages/web/README.md).

## Releases

Push a tag that matches `package.json` to publish the CLI:

```sh
git tag v0.6.0 && git push origin v0.6.0
```

`.github/workflows/release.yml` compiles `codeloops-<os>-<arch>.tar.gz` for
darwin-arm64, darwin-x64 (ad-hoc signed on macOS), linux-x64, and linux-arm64,
writes `SHA256SUMS.txt`, tests `scripts/install.sh` against the assets, and
creates the GitHub release marked latest. Build the same assets locally with
`bun scripts/release-assets.ts build && bun scripts/release-assets.ts sums`.

`https://codeloops.ai/install.sh` is `scripts/install.sh`, copied into the
landing page build. It installs the latest release unless `CODELOOPS_VERSION`
is set.

Homebrew: when the `HOMEBREW_TAP_TOKEN` secret (a token that can push to
`silvabyte/homebrew-tap`) is set, the workflow also writes
`Formula/codeloops.rb` there, so `brew install silvabyte/tap/codeloops` works.
Without the secret it skips that step.
