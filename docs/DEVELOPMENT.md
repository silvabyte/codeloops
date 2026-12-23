# Development

Requirements: Bun 1.3+, jq 1.7+ (the server runs jq for queries).

```sh
bun install
bun run check        # typecheck + Biome lint + all tests
bun test             # tests only
bun run format       # Biome format and safe fixes
bun run gen          # regenerate openapi/openapi.json, packages/client/src/generated, skills/codeloops/SKILL.md
bun run build        # compile dist/codeloops
bun run codeloops -- serve --data /tmp/cl   # run the CLI from source
bun run web:dev      # landing page dev server; see packages/web/README.md
```

## Changing the API

1. Edit the contract in `packages/api/src` (schemas in `schema.ts`, endpoints in
   `index.ts`).
2. Implement it in `packages/server/src/http.ts` and the storage core.
3. Run `bun run gen` and commit the spec and generated client with the change.
4. Add a facade method in `packages/client/src/index.ts` and a CLI command if
   useful.

`test/openapi.test.ts` fails when the committed spec or client is stale.

## Code map

| Path | What lives there |
| --- | --- |
| `packages/api/src/schema.ts` | Domain schemas. Field names are also the NDJSON field names. |
| `packages/api/src/index.ts` | `CodeLoopsApi`, auth middleware tag, `CurrentPrincipal`. |
| `packages/api/src/codeSamples.ts` | Signed curl samples (`x-codeSamples`) added to every operation in the spec. |
| `packages/api/src/signing.ts` | Ed25519 request signing: API key format, key pairs, canonical string, header format, verification. |
| `packages/server/src/sessions.ts` | `SessionStore`: registry fold, append, search, pickup, query records. |
| `packages/server/src/directory.ts` | Tenants, users, signup, login, API keys, invites. |
| `packages/server/src/ndjson.ts` | Append-only NDJSON I/O. |
| `packages/server/src/jq.ts` | Sandboxed jq runner. |
| `packages/server/src/context.ts` | Markdown pickup briefing. |
| `packages/server/src/http.ts` | Effect handlers, auth middleware, the API index, `/docs`, and `/docs.md`. |
| `packages/server/src/apidocs.ts` | Markdown API reference rendered from the OpenAPI spec. |
| `packages/server/src/signing.ts` | Signed request verification and the nonce cache. |
| `packages/server/src/log.ts` | Structured server logs and secret redaction. |
| `packages/server/src/trace.ts` | Request ids and the one-line-per-request log. |
| `packages/server/src/ratelimit.ts` | Per-client token buckets, trusted client IP, 429 responses. |
| `packages/cli/src/commands.ts` | CLI dispatch, session, init, serve, and admin commands. |
| `packages/cli/src/account.ts` | `connect`, signup, login, keys, invites, `prompt`. |
| `packages/cli/src/guide.ts` | Agent instructions and the agent skill. Source of `skills/codeloops/SKILL.md`. |
| `packages/cli/src/help.ts` | Overview help and per-command help with examples. |
| `packages/cli/src/config.ts` | Client config: per-tenant profiles and resolution order. |
| `packages/cli/src/trace.ts` | CLI trace ids, `--debug`, and the CLI log file. |
| `packages/web` | Static landing page (Bun HTML bundler). Not part of the binary. |
| `scripts/install.sh` | The installer served at codeloops.ai/install.sh. |
| `scripts/release-assets.ts` | Release archives, `SHA256SUMS.txt`, and the Homebrew formula. See [deploy](DEPLOY.md#releases). |
| `skills/codeloops/SKILL.md` | Generated agent skill (`bun run gen`). |
| `deploy/` | systemd units, tunnel config, install script, and the deploy command (`deploy-api.sh`, run by `.github/workflows/deploy-api.yml`, tested in `test/deploy-api.test.ts`) for api.codeloops.ai. See [deploy](DEPLOY.md). |
| `test/helpers.ts` | Isolated servers, users, and CLI subprocesses for tests. |

## Tests

| File | Proves |
| --- | --- |
| `packages/server/test/storage.test.ts` | NDJSON layout, jq on raw files, append-only bytes, restart, concurrency, torn writes. |
| `packages/server/test/api.test.ts` | REST behavior, validation, no delete routes. |
| `packages/server/test/tenancy.test.ts` | Tenant and user isolation, roles, key revocation. |
| `packages/server/test/auth.test.ts` | Signup modes, invites, login, rate limit, API keys, isolation of self-service tenants. |
| `packages/server/test/signing.test.ts` | Request signing: Ed25519 test vector, key pairs, key format, public-key-only storage, replay, stale and early timestamps, tampering, unsigned and bearer rejection, revoked and pre-signing keys, client, CLI, and `scripts/sign-request.sh`. |
| `packages/server/test/ratelimit.test.ts` | Signup squatting, key guessing, spoofed forwarding headers, bounded memory. |
| `packages/server/test/query.test.ts` | jq scopes, errors, sandbox, timeout. |
| `test/openapi.test.ts` | Spec contents and spec/client drift. |
| `packages/client/test/client.test.ts` | Generated client against a live server. |
| `packages/cli/test/cli.test.ts` | CLI commands as subprocesses. |
| `packages/cli/test/connect.test.ts` | Agent onboarding: connect, per-agent keys, two tenants, invites, logout. |
| `packages/web/test/site.test.ts` | Landing page motion math, story timing, copy rules, onboarding order, agent files, the comparison doc, signing vector, CSP, static build. |
| `test/tracing.e2e.test.ts` | CLI trace ids in server logs, doctor, no secrets in either log. |
| `test/install.test.ts` | `scripts/install.sh` against fake releases: checksums, archive checks, symlinks, platforms; the Homebrew formula. |
| `test/handoff.e2e.test.ts` | Claude to Grok to Codex to Claude handoff against `codeloops serve`. |

Tests use temporary data, config, and HOME directories and never touch
`~/.config/codeloops`, `~/.local/share/codeloops`, or `~/.local/state/codeloops`.
See [debugging](DEBUGGING.md) for logs and tracing.
