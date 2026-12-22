# Architecture

CodeLoops is a session registry. Agents write sessions; other agents find them and
continue. Everything is stored as append-only NDJSON and queried with jq.

## Packages

| Package | Role |
| --- | --- |
| `packages/api` | The contract: Effect schemas, errors, and the `HttpApi` definition. Source of truth for the OpenAPI spec. |
| `packages/server` | Storage core (`SessionStore`, `Directory`), jq runner, HTTP handlers, Bun server. |
| `packages/client` | TypeScript client. `src/generated` comes from `openapi/openapi.json`; `src/index.ts` is a thin facade. |
| `packages/cli` | The `codeloops` CLI. Session commands use the generated client over REST; `init` and `admin` write the local data directory. |

Flow: `packages/api` → `scripts/gen-openapi.ts` → `openapi/openapi.json` →
`scripts/gen-client.ts` → `packages/client/src/generated`. Tests fail when the
committed spec or client drifts from the contract.

## Storage layout

```text
<data>/system/principals.ndjson               tenant.created, user.created, token.issued, token.revoked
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
- Tokens are stored as SHA-256 hashes. `codeloops admin` changes are picked up by
  a running server without a restart.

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

## Scoping

- The tenant always comes from the bearer token, never from the request.
- `private` sessions are visible to their owner only, including to tenant admins.
- `tenant` sessions are readable and appendable by every user in the tenant.
- Metadata changes need the owner or a tenant admin (`403` otherwise).
- Anything outside your scope is `404`, so ids in other tenants cannot be probed.
- jq queries receive only records the caller can read.

## REST API

| Method and path | Purpose |
| --- | --- |
| `GET /health` | Liveness and version (no auth). |
| `GET /v1/me` | The caller. |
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
