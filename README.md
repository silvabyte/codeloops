# CodeLoops

Ever wish you could just say:

> Pick up the session I had in Claude about the XYZ project.

You already explained the problem to one agent, worked through the tradeoffs, and
made the decisions. Then you switch to Codex, Cursor, or Grok and explain it all
again.

CodeLoops is **the session layer for your AI agents**. Any agent can save its
session to CodeLoops, and any other agent can find it, read it, and pick it up
with full context. Every session is an append-only NDJSON log you can query with
`jq`. Use it from the CLI or the REST API. Multi-tenant and multi-user.

## Quick start

You need [Bun](https://bun.sh) 1.3+ and [jq](https://jqlang.org) 1.7+.

```sh
git clone https://github.com/silvabyte/codeloops.git && cd codeloops
bun install && bun run build     # builds one binary: dist/codeloops
export PATH="$PWD/dist:$PATH"

codeloops init                   # creates your tenant and saves a token
codeloops serve &                # http://127.0.0.1:4777, API docs at /docs
```

Prefer Docker? `docker build -t codeloops . && docker run -p 4777:4777 -v codeloops:/data codeloops`
(then `docker exec` into it for `codeloops admin` commands).

## Hand off between agents

**In Claude** (or any agent with a shell), save the session and leave a note:

```sh
codeloops save --agent claude --title "XYZ auth rewrite" --project xyz \
  --file session.jsonl \
  --note "Steps 1-2 done and tested. Next: remove cookies." --to codex
```

`--file` takes NDJSON/JSONL, a JSON array, plain text, or `-` for stdin. The original
records are kept verbatim.

**In Codex**, ask: "pick up the XYZ session from CodeLoops". Under the hood:

```sh
codeloops pickup xyz --from claude --agent codex
```

That prints a Markdown briefing: the handoff note, summary, and full transcript.
Codex records progress and hands back:

```sh
codeloops append ses_... --agent codex --role assistant "Cookies removed."
codeloops handoff ses_... --agent codex --to claude --note "Done. Review the flag."
```

**Teach every agent once.** Paste the instructions into `AGENTS.md`, `CLAUDE.md`,
or your Grok or ChatGPT custom instructions:

```sh
codeloops prompt >> AGENTS.md
```

Set `CODELOOPS_AGENT=codex` (and so on) in each agent's environment so you can
drop `--agent`.

## REST, for agents without a shell

```sh
TOKEN=$(jq -r .token ~/.config/codeloops/config.json)
# Grok: "add an entry so I can pick this up in Codex"
curl -s localhost:4777/v1/sessions/ses_.../handoff -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"agent":"grok","to":"codex","note":"Finish step 3"}'
# Any agent: find and pick up in one call
curl -s localhost:4777/v1/pickup -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"agent":"codex","query":"xyz","from":"claude"}' | jq -r .context
```

The spec is at [`openapi/openapi.json`](openapi/openapi.json) and served at
`/openapi.json`. A generated TypeScript client lives in
[`packages/client`](packages/client). Cloud agents such as Grok on the web need a
public URL: `cloudflared tunnel --url http://127.0.0.1:4777`.

## Find and query

```sh
codeloops find "rate limiting" --from cursor       # ranked search
codeloops query --scope entries 'select(.agent=="codex") | .content'
jq 'select(.role=="assistant")' ~/.local/share/codeloops/tenants/personal/sessions/ses_*.ndjson
```

Sessions are never deleted. `codeloops update ID --archive` hides one from default
listings. Add teammates with `codeloops users add NAME` (they get their own token);
share a session with `--shared`.

## Read next

| Topic | Guide |
| --- | --- |
| Data model, scoping, storage layout, API | [Architecture](docs/ARCHITECTURE.md) |
| Build, test, regenerate the spec and client | [Development](docs/DEVELOPMENT.md) |
| Why Bun + Effect instead of the full CAFE stack | [STACK.md](STACK.md) |

## License

[MIT](LICENSE) © Mat Silva / SilvaByte
