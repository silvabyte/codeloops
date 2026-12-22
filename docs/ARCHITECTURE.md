# Architecture

CodeLoops is a session registry. Agents write sessions; other agents find them and
continue. Everything is stored as append-only NDJSON and queried with jq.

## Packages

| Package | Role |
| --- | --- |
| `packages/api` | The contract: Effect schemas, errors, and the `HttpApi` definition. Source of truth for the OpenAPI spec. |
| `packages/server` | Storage core (`SessionStore`, `Directory`), jq runner, HTTP handlers, Bun server. |
| `packages/client` | TypeScript client. `src/generated` comes from `openapi/openapi.json`; `src/index.ts` is a thin facade. |
| `packages/cli` | The `codeloops` CLI. Session and account commands use the generated client over REST; `init` and `admin` write the local data directory. |
| `packages/web` | The static landing page. No dependency on the other packages. |

Flow: `packages/api` → `scripts/gen-openapi.ts` → `openapi/openapi.json` →
`scripts/gen-client.ts` → `packages/client/src/generated`. Tests fail when the
committed spec or client drifts from the contract.

## Storage layout

```text
<data>/system/principals.ndjson               tenant.created, user.created, user.password, token.issued,
                                              token.revoked, invite.created, invite.used
<data>/tenants/<tenant>/registry.ndjson       create and update events for sessions
<data>/tenants/<tenant>/sessions/<id>.ndjson  the session log: one entry per line
```

- Files are opened for append only. No code path rewrites or removes a line.
- Session state (title, status, counts, agents, latest handoff) is the fold of the
  registry events plus the session log. It is cached in memory and rebuilt on
  start.
- Writes to one file are serialized in process; each append is fsynced. If a crash
  tears the last line, the next append starts on a fresh line and readers skip the
  torn fragment.
- API keys and invite codes are stored as SHA-256 hashes, passwords as argon2id
  hashes. `codeloops admin` changes are picked up by a running server without a
  restart.

## Data model

- **Session**: `id`, `tenant`, `owner`, `title`, `project`, `summary`, `tags`,
  `visibility` (`private` or `tenant`), `status` (`open` or `archived`), `agent`
  (creator), `agents` (everyone who wrote), `entryCount`, `handoff` (latest note).
- **Entry**: `id`, `session`, `seq` (1-based, gapless), `at`, `author` (user),
  `agent`, `kind` (`message`, `note`, `tool`, `event`, `handoff`, `pickup`),
  `role`, `content`, optional `model`, `sourceId`, `sourceAt`, `to`, and `data`
  (the original source record, verbatim).

Create, read, update metadata, and append are supported. Hard delete is not.
Archive with `PATCH {status: "archived"}`.

## Accounts and auth

- A **tenant** is a session network: personal side projects in one
  (`silvabyte`), company work in another (`dovenmuehle`). A **user** is unique
  within a tenant, so `mat` in two tenants is two separate principals.
- Auth is one thing: an **API key** (`cl_...`). Clients sign each request with
  it (see [request signing](#request-signing)); servers in `any` mode also take
  it as `Authorization: Bearer`. A key belongs to one user in one tenant and may
  carry an agent label. Issue one key per agent so each can be revoked alone.
  Keys never expire; revoke them.
- Getting a key: `POST /v1/signup`, `POST /v1/login` (password), `POST /v1/keys`
  (with a key you already have), or `codeloops admin key issue` (operator).
- Signup modes, set with `serve --signup` or `CODELOOPS_SIGNUP`:
  - `invite` (default, private server): signup needs an invite code. New
    tenants come from `codeloops init` or `codeloops admin`.
  - `open` (hosted server): anyone can create a new tenant and becomes its
    admin.
  - In both modes, joining an existing tenant needs an invite from one of its
    admins. Invites are single use, bound to the tenant, optionally to a user
    name, and expire (7 days by default).
- Passwords are optional. Login answers the same 401 for an unknown tenant,
  an unknown user, a missing password, or a wrong one, and returns 429 after 10
  failures for one user in 15 minutes.
- Members list and revoke their own keys; tenant admins list and revoke every
  key in their tenant and create invites.

### Request signing

The API key is a shared secret between client and server. Signed requests never
send it, and each signature is good for one request.

```text
Authorization: CodeLoops-HMAC-SHA256 Credential=<id>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>

keyHash    = hex(SHA-256(apiKey))                                  the hash the server already stores
credential = hex(HMAC-SHA256(keyHash, "codeloops/v1/credential"))[0:32]
signingKey = HMAC-SHA256(keyHash, "codeloops/v1/signing")
Signature  = hex(HMAC-SHA256(signingKey, canonical))
canonical  = "CODELOOPS-HMAC-SHA256\n<ts>\n<nonce>\n<METHOD>\n<path>\n<query>\n<hex SHA-256(body)>"
```

`packages/api/src/signing.ts` implements it for the client and server;
`packages/server/test/signing.test.ts` pins a test vector.

The server rejects a signed request with 401 when:

- the header is malformed, or the nonce is not 16 to 128 base64url characters;
- the timestamp is more than 300 seconds from the server clock;
- the timestamp predates the server start (the nonce cache is in memory, so a
  restart cannot reopen the window for a captured request);
- the credential is unknown or revoked, or the signature does not match;
- the nonce was already used with that key in the window.

Nonces are recorded only after the signature checks out, so callers without
the key cannot fill the cache. The cache holds at most 100,000 nonces and drops
them once their timestamp leaves the window.

Auth modes, set with `serve --auth` or `CODELOOPS_AUTH`:

- `any` (default): signed requests and bearer keys both work. Existing keys and
  older clients keep working; signed requests are fully verified.
- `signed`: bearer keys get 401 with an upgrade hint. `GET /health` reports
  the mode.

Rollout: deploy the server first (it accepts both), then upgrade clients (the
CLI and `@codeloops/client` sign by default), then switch the server to
`signed`. `CODELOOPS_CLIENT_AUTH=bearer` (or `auth: "bearer"` in the client)
talks to servers that predate signing. No key needs reissuing.

Tradeoff: the signing key derives from the stored hash, so a copy of
`principals.ndjson` can sign requests in `signed` mode, as a copy of the API key
could. Bearer-only auth did not have that property. Keep the data directory
private (the deploy unit uses mode 0700 and `UMask=0077`).

### CLI connections

`codeloops connect --tenant T --user U --agent A` is the agent entry point. It
uses, in order: `--token`, the saved login for T, `--invite`, `--password` (on
an open server, a failed login for a new tenant signs up instead), then open
signup. It then issues agent A its own key and prints the agent instructions.

The client config holds one profile per tenant (server URL, user key, and
per-agent keys). Commands use the profile named by `--tenant`, then
`CODELOOPS_TENANT`, then `current` (set by `connect` and `use`). A profile's keys
are only sent to that profile's server.

## Scoping

- The tenant always comes from the API key, never from the request.
- `private` sessions are visible to their owner only, including to tenant admins.
- `tenant` sessions are readable and appendable by every user in the tenant.
- Metadata changes need the owner or a tenant admin (`403` otherwise).
- Anything outside your scope is `404`, so ids in other tenants cannot be probed.
- jq queries receive only records the caller can read.

## REST API

| Method and path | Purpose |
| --- | --- |
| `GET /health` | Liveness, version, and signup mode (no auth). |
| `POST /v1/signup` | Create an account, get an API key (no auth). |
| `POST /v1/login` | Password for a new API key (no auth). |
| `GET /v1/me` | The caller, including the key's agent label and id. |
| `POST /v1/me/password` | Set or change your password. |
| `GET/POST /v1/keys` | List your keys (admins: the tenant's); issue another. |
| `POST /v1/keys/{id}/revoke` | Revoke a key. |
| `POST /v1/sessions` | Create, optionally with entries. |
| `GET /v1/sessions` | Search: `q`, `project`, `agent`, `tag`, `owner`, `status`, `limit`. |
| `GET /v1/sessions/{id}` | Read state. |
| `PATCH /v1/sessions/{id}` | Update metadata or archive. |
| `POST /v1/sessions/{id}/entries` | Append entries. |
| `GET /v1/sessions/{id}/entries` | Page entries: `after`, `limit`. |
| `GET /v1/sessions/{id}/ndjson` | The raw log. |
| `POST /v1/sessions/{id}/handoff` | Leave a handoff note for another agent. |
| `POST /v1/sessions/{id}/pickup` | Full context to continue; records the pickup. |
| `POST /v1/pickup` | Find the best match and pick it up in one call. |
| `POST /v1/query` | jq over `sessions`, `entries`, or `registry`. |
| `GET/POST /v1/users` | Tenant admins list and add users. |
| `POST /v1/invites` | Tenant admins create a single-use invite code. |

`/openapi.json` serves the spec; `/docs` serves interactive docs.

## Search and pickup

`q` splits on whitespace; every term must match. Hits in title, project, summary,
tags, agents, or the handoff note score higher than hits in entry text. Ties go to
the most recent session. Pickup returns the latest 200 entries by default
(`maxEntries`), the latest handoff, and a Markdown `context` briefing any agent can
read.

## jq sandbox

Input goes in on stdin and jq runs with an empty environment. `import`, `include`,
`input_filename`, and module introspection are rejected. Queries time out after
5 seconds, and output is capped.
