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
- API keys are stored as Ed25519 public keys (see
  [request signing](#request-signing)), invite codes as SHA-256 hashes, and
  passwords as argon2id hashes. The server holds no secret that can sign a
  request. `codeloops admin` changes are picked up by a
  running server without a restart.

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
- Auth is one thing: an **API key** (`cl_...`) that signs every request (see
  [request signing](#request-signing)). The key is never sent after it is
  issued. A key belongs to one user in one tenant and may carry an agent label. Issue one key per agent so each can be revoked alone.
  Keys never expire; revoke them.
- Getting a key: `POST /v1/signup`, `POST /v1/login` (password), `POST /v1/keys`
  (with a key you already have), or `codeloops admin key issue` (operator).
- Signup modes, set with `serve --signup` or `CODELOOPS_SIGNUP`:
  - `invite` (default, private server): signup needs an invite code. New
    tenants come from `codeloops init` or `codeloops admin`.
  - `open` (hosted server): anyone can create a new tenant and becomes its
    admin. Creating a tenant needs a password, so the creator can log in again
    from another machine; `codeloops connect` and `signup` generate one and show
    it once when none is given. Example names people copy from docs (`acme`,
    `demo`, `test`, `example`, `you`, and a few more in `RESERVED_TENANTS`) are
    refused, so the second person to paste an example does not collide with
    the first. Operators can still create any name locally.
  - In both modes, joining an existing tenant needs an invite from one of its
    admins. Invites are single use, bound to the tenant, optionally to a user
    name, and expire (7 days by default).
- Passwords are optional for invited users. Login answers the same 401 for an unknown tenant,
  an unknown user, a missing password, or a wrong one, and returns 429 after 10
  failures for one user in 15 minutes.
- Members list and revoke their own keys; tenant admins list and revoke every
  key in their tenant and create invites.

### Request signing

Signed requests are the only way in. The API key is an Ed25519 private key
that only the client holds; the server stores the matching public key.
Requests carry a signature, never the key, and each signature is good for one
request.

```text
apiKey     = cl_<id>_<privateKey>     id: 24 chars [0-9a-z]; privateKey: 32 byte Ed25519 seed (RFC 8032), base64url (43 chars)
keyId      = tok_<id>                 public: shown in key lists and logs
Authorization: CodeLoops-Ed25519 Credential=<keyId>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>
Signature  = hex(Ed25519-sign(privateKey, canonical))   64 bytes, 128 hex chars
canonical  = "CODELOOPS-ED25519\n<keyId>\n<ts>\n<nonce>\n<METHOD>\n<path>\n<query>\n<hex SHA-256(body)>"
```

`<query>` is the raw query string without `?`, empty when there is none.
`packages/api/src/signing.ts` is the reference implementation, and
`packages/server/test/signing.test.ts` pins a test vector that matches
`openssl pkeyutl -sign -rawin`.
`codeloops sign METHOD URL` and `scripts/sign-request.sh` print the header for
curl and other raw HTTP clients (the script needs OpenSSL 3).

The server answers 401 when:

- the Authorization header is missing, uses another scheme (`Bearer` included),
  or is malformed, or the nonce is not 16 to 128 base64url characters;
- the timestamp is more than 300 seconds from the server clock;
- the timestamp predates the server start (the nonce cache is in memory, so a
  restart cannot reopen the window for a captured request);
- the key id is unknown or revoked, or the signature does not match;
- the key already used the nonce in the window.

Nonces are recorded only after the signature checks out, so callers without
the key cannot fill the cache. Each key may hold 10,000 live nonces (about 33
requests a second, sustained), so one busy key cannot crowd out another.
Nonces drop out once their timestamp leaves the window.

**Key storage.** When the server issues a key (signup, login, `POST /v1/keys`,
`codeloops admin`), it generates an Ed25519 key pair, returns the private key
once inside the API key, and appends only the public key to
`principals.ndjson`. Nothing on the server can sign a request: a copy of the
data directory, a backup, or a read of the whole host yields public keys,
argon2id password hashes, and invite hashes. There is no server key to back
up, rotate, or lose. Revoke a key to retire it; issue a new one to rotate.

**Upgrading from earlier keys.** There is no compatibility mode. Bearer keys
and HMAC keys (sealed under the old `server.key`) have no public key, so they
are ignored; they stay in the append-only log. HMAC keys have the same
`cl_<id>_<43 chars>` shape, so clients still try them and the server answers
401 "unknown or revoked API key", naming `codeloops connect` and `codeloops
login`. The old `server.key` file is no longer read; delete it. After upgrading the server and CLI, each user runs
`codeloops connect --tenant T --user U --agent A` (or `codeloops login`) for new
keys, or an operator runs `codeloops admin key issue T U --agent A` and hands
the key over (`codeloops login --token KEY`).

### Rate limits

`packages/server/src/ratelimit.ts` runs before routing, so abusive traffic never
reaches storage or argon2. Each rule is an in-memory token bucket per client
address:

| Rule | Limit | Charged on |
| --- | --- | --- |
| `requests` | 600 per minute | every request |
| `signup` | 10 per hour | every `POST /v1/signup` |
| `signupCreated` | 5 per day | 2xx signups only, so taken names and typos are free |
| `signupGlobal` | 100 per hour, whole server | 2xx signups only |
| `login` | 20 per 15 minutes | every `POST /v1/login` |
| `badKeys` | 20 per 15 minutes | 401 responses on authenticated routes |
| `accountWrites` | 30 per hour | `POST` to keys, users, invites, and password |

- A rejected request answers 429 `RateLimited` with `Retry-After` and charges
  nothing, so a blocked client recovers at the normal refill rate. Responses
  carry `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` for the
  tightest matching rule.
- Clients are keyed by IP; IPv6 by /64. `cf-connecting-ip`, then the last
  `x-forwarded-for` hop, is believed only when the socket peer is loopback
  (cloudflared or a local reverse proxy). From any other peer those headers are
  ignored, so they cannot be spoofed.
- Direct loopback requests without a forwarding header are the operator's own
  machine and are not limited.
- State is in memory, bounded at 100,000 buckets, and resets on restart.
- `CODELOOPS_RATE_LIMIT=off` disables limits. Embedders pass
  `rateLimit: false` or per-rule overrides to `makeServices` or `serve`.
- Behind Docker port publishing every peer can look like the bridge gateway, so
  all clients share one bucket. Put a loopback proxy in front or turn limits off.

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
| `GET /` | API index: name, version, signup mode, and links to the docs (no auth). |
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

`/openapi.json` serves the spec, `/docs` serves interactive docs (Scalar, pinned,
loaded from jsDelivr), and `/docs.md` serves the whole API as compact markdown for
agents. The spec lists the hosted and local servers and a summary per operation.
The auth tag carries the signing guide, and every operation has a curl sample in
`x-codeSamples` that signs with `codeloops sign`. Scalar renders the custom
`CodeLoops-Ed25519` scheme as Basic auth and cannot sign, so `/docs` hides its
generated snippets and Test Request button and shows only those samples.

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
