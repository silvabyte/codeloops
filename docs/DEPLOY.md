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

[`deploy-api.yml`](../.github/workflows/deploy-api.yml) redeploys the server
after `CI` passes on `main`. It can also be run by hand from the Actions tab.
It runs in the `production` environment, which only `main` can deploy to, so
fork PRs never see its credentials.

1. Skips the run if `main` has moved past the commit; the newer run deploys.
2. Hashes the build inputs (`packages/{api,cli,client,server}`,
   `package.json`, `bun.lock`, `tsconfig.json`, `deploy/deploy-api.sh`, and
   the workflow itself) and builds `codeloops` for linux-x64.
3. Joins the tailnet as an ephemeral `tag:ci` node with workload identity
   federation. No Tailscale secret is stored in GitHub.
4. Runs `ssh <host> deploy <hash> < bundle.tar.gz`. The bundle holds the
   binary and `deploy-api.sh`.

On the host, the deploy key is pinned to one command,
`~/.local/bin/codeloops-deploy-api` ([`deploy-api.sh`](../deploy/deploy-api.sh)).
It accepts only `deploy <sha256>`, then:

1. Does nothing if that hash is already live and healthy. Docs-only merges do
   not restart the server.
2. Starts the new binary on `127.0.0.1:47780` with an empty temp data dir. It
   must answer `/health`, or the live binary is never touched.
3. Copies the live binary to `~/.local/state/codeloops-deploy/rollback`, swaps
   the new one in with an atomic rename, restarts `codeloops-server`, and
   requires `/health` with the new version, still healthy after 5 seconds.
4. If that fails, it swaps `rollback` back in, restarts, and fails the run.
5. On success it records the hash and installs the bundled `deploy-api.sh`
   for the next deploy.

The script never opens the data dir. Storage is append-only NDJSON with no
migrations, so rolling the binary back is always safe for data. Its output is
the GitHub run log.

#### One-time setup

Tailscale admin console:

1. ACL policy: add `"tag:ci": ["autogroup:admin"]` to `tagOwners`, and a grant
   that lets `tag:ci` reach only the API host on port 22:
   `{"src": ["tag:ci"], "dst": ["<host-ip>"], "ip": ["tcp:22"]}`.
2. Trust credentials: add an OpenID Connect credential with issuer GitHub,
   subject `repo:silvabyte/codeloops:environment:production`, scope
   `auth_keys` (write), and tag `tag:ci`. Note its client ID and audience.

API host:

3. Install the deploy command: `deploy/install-server.sh` from a checkout of
   `main`, or just
   `install -m 755 deploy/deploy-api.sh ~/.local/bin/codeloops-deploy-api`.
4. Make a key pair for the workflow
   (`ssh-keygen -t ed25519 -N "" -C codeloops-deploy -f deploy_key`) and add
   the public key to `~/.ssh/authorized_keys`, pinned to the command and to
   tailnet addresses:

   ```text
   restrict,from="100.64.0.0/10,fd7a:115c:a1e0::/48",command="/home/<user>/.local/bin/codeloops-deploy-api" ssh-ed25519 AAAA... codeloops-deploy
   ```

GitHub, repo settings:

5. Environment `production`, deployment branches limited to `main`, with:
   - secret `DEPLOY_SSH_KEY`: the private key from step 4 (then delete the file)
   - variables `TS_OAUTH_CLIENT_ID` and `TS_AUDIENCE` from step 2
   - variables `DEPLOY_HOST` (the host's tailnet IP) and `DEPLOY_USER`
   - variable `DEPLOY_KNOWN_HOSTS`: `ssh-keyscan -t ed25519 <host-ip>`, checked
     against `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host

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
