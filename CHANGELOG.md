# Changelog

## 0.6.0: NDJSON session layer rewrite (unreleased)

CodeLoops is rewritten from the ground up as the session layer for AI agents, on
Bun + Effect. It replaces the Rust session-history service; see [Before 0.6.0](#before-060).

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
  problem to a cross-agent handoff, then agent-first setup (agent and terminal
  tabs), a verify block, works-with, where CodeLoops fits next to other tools,
  and limits and status. Static build,
  deployable to any host.
- Agent onboarding: one line to paste to an agent, pointing at
  `codeloops.ai/llms.txt`, a short policy for agents (ask before installing,
  stop on unsupported platforms, never invent tenants, done means `doctor`
  passes). The site also serves `llms-full.txt`, markdown twins, `skill.md`,
  `cli.md`, `api.md`, `signing.md` with a test vector, `compare.md` (a dated,
  sourced comparison with other tools), `changelog.json`, and a
  real 404 for unknown paths.
- Releases: compiled binaries for macOS and Linux with `SHA256SUMS.txt`,
  `curl -fsSL https://codeloops.ai/install.sh | sh` (checksums verified fail
  closed), an optional Homebrew tap, and `codeloops --version`.
- CLI: `codeloops help CMD` and `CMD --help` with working examples and exit
  codes, `prompt --skill` (the agent skill, also in `skills/codeloops/SKILL.md`),
  `connect --write-instructions FILE`, and a suggested next step after connect.
- API: `GET /` is an index, `GET /docs.md` is the API as markdown, `/docs` is a
  few KB (Scalar from a pinned CDN build), and the spec lists servers and a
  summary per operation.
- Breaking: open signup needs a password to create a tenant (`connect`
  generates one and shows it once), and refuses example names such as `acme`,
  `demo`, and `test`.

## Before 0.6.0

Earlier CodeLoops releases were different products and share no code with this
one. The rewrite was versioned 0.2.0 during development and ships as 0.6.0, so
its versions sort above the archived `v0.5.1` release. History stays in git:

- Rust session-history service: last on `main` at
  [`f2ad837`](https://github.com/silvabyte/codeloops/tree/f2ad837), removed in `f4616d2`.
- Actor-critic MCP server, releases `v0.0.1` to
  [`v0.5.1`](https://github.com/silvabyte/codeloops/releases/tag/v0.5.1): tags and branch
  [`archive/actor-critic-2026-09-10-4f12b13`](https://github.com/silvabyte/codeloops/tree/archive/actor-critic-2026-09-10-4f12b13).
