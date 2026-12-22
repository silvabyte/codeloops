# Changelog

## 0.2.0: NDJSON session layer rewrite (unreleased)

CodeLoops is rewritten from the ground up as the session layer for AI agents, on
Bun + Effect. It replaces the Rust session-history service; see [Before 0.2.0](#before-020).

- Append-only NDJSON storage: one log per session, a registry log per tenant.
- Multi-tenant, multi-user scoping with API keys, private and tenant-shared
  sessions, and tenant admins.
- REST API defined with Effect `HttpApi`, OpenAPI 3.1 spec in `openapi/`, and a
  generated TypeScript client in `packages/client`.
- Cross-agent handoff: `save`, `handoff`, `find`, `pickup`, and `POST /v1/pickup`.
- jq queries over everything the caller can see, via CLI and REST.
- Single compiled binary and a Docker image. MIT licensed.
- Accounts and agent onboarding: `codeloops connect --tenant T --user U --agent A`
  joins an agent to a tenant in one command. Self-service signup (`invite` or
  `open` server mode), password login, single-use invites, and per-agent API keys
  that can be listed and revoked. The CLI keeps one profile per tenant.
- Observability: every CLI run has a trace id sent as `x-request-id`, logged by
  the server on one structured line per request (caller, op, session, status,
  timing) and by the CLI in `~/.local/state/codeloops/cli.log`. `--debug`,
  `codeloops doctor`, and `CODELOOPS_LOG_LEVEL`/`CODELOOPS_LOG_FORMAT`. Secrets
  are never logged. See `docs/DEBUGGING.md`.
- Request signing is the only auth. Every request is signed with the API key
  (`CodeLoops-Ed25519`, a timestamp, and a one-time nonce), so the key never
  goes on the wire, and the server rejects unsigned and bearer requests, replayed
  nonces, and timestamps outside a 300 second window. API keys are
  `cl_<id>_<private key>`, an Ed25519 private key; the server stores only the
  public key and holds no secret that can sign. There is no server key file.
  `codeloops sign` and `scripts/sign-request.sh` sign requests for curl.
  Breaking: keys issued before this change no longer authenticate. After
  upgrading, run `codeloops connect` (or `login`) again, or have an operator
  run `codeloops admin key issue`.
- Rate limits: per-client token buckets on signup, login, account writes, bad
  API keys, and all requests, plus a server-wide cap on new accounts. 429
  `RateLimited` with `Retry-After`. Client IP comes from `cf-connecting-ip` only
  when relayed by a loopback proxy. `CODELOOPS_RATE_LIMIT=off` disables them.
- Landing page in `packages/web`: a scroll-driven story from the copy-paste
  problem to a cross-agent handoff. Static build, deployable to any host.

## Before 0.2.0

Earlier CodeLoops releases were different products and share no code with this
one. Their history stays in git:

- Rust session-history service: last on `main` at
  [`f2ad837`](https://github.com/silvabyte/codeloops/tree/f2ad837), removed in `f4616d2`.
- Actor-critic MCP server, releases `v0.0.1` to
  [`v0.5.1`](https://github.com/silvabyte/codeloops/releases/tag/v0.5.1): tags and branch
  [`archive/actor-critic-2026-09-10-4f12b13`](https://github.com/silvabyte/codeloops/tree/archive/actor-critic-2026-09-10-4f12b13).
