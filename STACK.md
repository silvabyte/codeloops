# Why this stack

**Choice: Bun + Effect, self-hosted, with plain NDJSON files on disk and the real
`jq` CLI.** It ships as one compiled binary (`dist/codeloops`) or a Docker image.

That is half of CAFE. It keeps the parts that matter here (Effect and Bun, the
same `effect/http-api` contract pattern as `mend`) and drops Cloudflare Workers,
Alchemy, and Foldkit for v1.

## What CAFE would cost here

CAFE is great for edge apps backed by D1 or KV. CodeLoops has three hard
requirements that fight Workers:

1. **The backend is NDJSON, append-only.** Workers have no filesystem, and R2
   objects cannot be appended to. Every append becomes read the whole log,
   rewrite the whole log, with races between agents writing at once. The fix is a
   Durable Object per session or tenant to serialize writes. At that point the
   real store is Durable Object SQLite and NDJSON is only an export format. CodeLoops
   needs NDJSON as the store, not as a view.
2. **Queries are jq.** Workers cannot spawn the `jq` binary. You would need a WASM
   build of jq, inside Worker CPU and memory limits. Here the server runs the real
   jq 1.7+ binary, sandboxed with an empty environment, no module loading, and a
   timeout.
3. **The agents are mostly local.** Claude Code, Codex, Cursor, and OpenCode run on
   your machine. A local binary works offline, keeps history private by default,
   and stores it as files you can `jq`, `grep`, back up, or sync.

Foldkit has nothing to render yet. The UI is the CLI plus interactive API docs at
`/docs`. Alchemy has nothing to provision for a single binary and a data
directory.

## What we kept from CAFE

- **Effect 4 `HttpApi`** defines the contract in `packages/api`, like `mend`'s
  `packages/api`. The same definition drives the server, the OpenAPI 3.1 spec,
  and, through the spec, the generated client. The server, spec, and client cannot
  drift; tests fail if they do.
- **Bun** for runtime, tests, workspaces, and `bun build --compile`.
- The same TypeScript settings as `mend` (`tsconfig.json`).

## The one thing Cloudflare does better

Grok on the web, ChatGPT, and other cloud agents cannot reach `127.0.0.1`. When you
want them to call CodeLoops, put the server on a public URL. The cheapest path
still uses Cloudflare, without code changes:

```sh
cloudflared tunnel --url http://127.0.0.1:4777
```

Or run the Docker image on any VPS (`docker run -p 4777:4777 -v codeloops:/data -v codeloops-key:/key`).
Every request is signed with an API key (the key itself is never sent), and tenants are isolated.

## If we move to Workers later

The HTTP layer is already a web `fetch` handler (`fetchHandler` in
`packages/server/src/serve.ts`), and all storage goes through two classes,
`SessionStore` and `Directory`. A Workers port would mean writing a Durable Object
store with the same methods, using jq compiled to WASM, and adding an
`alchemy.run.ts`. The API, spec, client, and CLI stay the same. Do this when
zero-ops public hosting matters more than files on disk.
