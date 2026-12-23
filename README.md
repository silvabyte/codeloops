# CodeLoops

What you want to type into Codex:

> Pick up the session I had in Claude about the XYZ project.

Except Codex has never heard of XYZ. You already explained the problem to one
agent, worked through the tradeoffs, and made the decisions. Now you copy, paste,
and explain it all again. You are the clipboard.

**Agents save their work to CodeLoops. Any other agent picks it up.** The plan,
the decisions, the transcript, and a note on what comes next. Agents save when you
ask them to or when their instructions say to; nothing is captured in the
background. Every session is an append-only NDJSON log you can read with `jq`. Use
it from the CLI or the REST API. Multi-tenant and multi-user.

## Quick start

Paste this to any agent with a shell (Claude Code, Codex, Cursor, OpenCode):

> Read https://codeloops.ai/llms.txt, install CodeLoops, and connect yourself.

Or do it yourself. One binary for macOS (arm64, x64) and Linux (x64, arm64):

```sh
curl -fsSL https://codeloops.ai/install.sh | sh     # verifies SHA-256 sums; installs to ~/.codeloops
codeloops connect --tenant <your-name> --user <you> --agent claude
codeloops doctor                                    # every check says ok
```

`connect` uses the hosted server, `https://api.codeloops.ai`, where anyone can
create a tenant. A new tenant gets a password, printed once: keep it, it logs
you in from another machine. Example names like `acme` are reserved.

**Run your own server** to keep sessions on your disk as plain files. The server
needs [jq](https://jqlang.org) 1.7+ for queries; clients do not.

```sh
codeloops init --tenant <your-name> --user <you>   # your tenant, you as admin, saved login
codeloops serve &                                  # http://127.0.0.1:4777, docs at /docs and /docs.md
```

Docker: `docker build -t codeloops . && docker run -p 4777:4777 -v codeloops:/data codeloops`
(then `docker exec` into it for `codeloops admin` commands).

From source: [Bun](https://bun.sh) 1.3+, then `bun install && bun run build`
builds `dist/codeloops`. See [development](docs/DEVELOPMENT.md).

**Agents** read [llms.txt](https://codeloops.ai/llms.txt), the
[skill](skills/codeloops/SKILL.md) (`codeloops prompt --skill`), and
`codeloops help <command>`.

## Connect your agents

Tell any agent with a shell:

> Connect yourself to CodeLoops for tenant silvabyte as user mat.

The agent runs:

```sh
codeloops connect --tenant silvabyte --user mat --agent claude
```

On a machine where you are already logged in, that is all. The agent gets its
own API key (revocable on its own), joins the tenant's sessions, and prints the
instructions it needs. Add `--write-instructions AGENTS.md` to save them where
every agent in the repo reads them. On a new machine, add `--password -` (reads stdin) or an
invite code.

Keep work and side projects apart with one tenant each. Every session, query,
and key is scoped to a tenant and a user; nothing crosses tenants.

```sh
codeloops connect --tenant dovenmuehle --user mat --agent claude
codeloops find --tenant silvabyte "rate limiting"     # or CODELOOPS_TENANT=silvabyte
codeloops use silvabyte                               # change the default
```

**Invite a teammate or a cloud agent.** A tenant admin runs:

```sh
codeloops invite --for alice
```

That prints one line to paste to the agent:

> Connect yourself to CodeLoops: run `codeloops connect --url http://... --tenant silvabyte --user alice --invite clinv_... --agent <your agent name>`, then follow the instructions it prints.

Invites are single use and expire in 7 days (`--ttl HOURS`, `--admin` for an admin).

**Accounts and keys.** Auth is an API key (`cl_...`). Every request is signed
with it, a timestamp, and a one-time nonce, so the key never goes on the wire
and a captured request cannot be replayed. There is no bearer mode. See
[request signing](docs/ARCHITECTURE.md#request-signing).

```sh
codeloops passwd --password -      # set a password so you can log in elsewhere
codeloops login --tenant silvabyte --user mat --password -
codeloops keys                     # list keys; keys create --agent ci; keys revoke tok_...
codeloops logout                   # revoke this machine's keys for the tenant
```

**Private or public server.** `codeloops serve` defaults to `--signup invite`:
only invited users join, and new tenants come from `codeloops init` or
`codeloops admin`. A hosted server runs `--signup open` (or `CODELOOPS_SIGNUP=open`):
anyone can create a new tenant and becomes its admin. In both modes, joining an
existing tenant needs an invite from one of its admins.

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
or your Grok or ChatGPT custom instructions. In a company repo, run this while
connected to the company tenant so the instructions pin it:

```sh
codeloops prompt --tenant dovenmuehle >> AGENTS.md
```

Set `CODELOOPS_AGENT=codex` (and so on) in each agent's environment so you can
drop `--agent`.

## REST, for agents without a shell

Signup and login are plain JSON. Every other call is signed: `codeloops sign`
prints the header, and [`scripts/sign-request.sh`](scripts/sign-request.sh) does
the same with only bash and openssl. Sign the exact bytes you send.

```sh
# Sign up with an invite (or a new tenant on an open server), or log in; both return an API key
curl -s localhost:4777/v1/signup -H 'content-type: application/json' \
  -d '{"tenant":"silvabyte","user":"alice","invite":"clinv_...","agent":"grok"}'
export CODELOOPS_TOKEN=$(curl -s localhost:4777/v1/login -H 'content-type: application/json' \
  -d '{"tenant":"silvabyte","user":"mat","password":"...","agent":"grok"}' | jq -r .token)
# Grok: "add an entry so I can pick this up in Codex"
body='{"agent":"grok","to":"codex","note":"Finish step 3"}'
curl -s localhost:4777/v1/sessions/ses_.../handoff -H 'content-type: application/json' --data-binary "$body" \
  -H "authorization: $(scripts/sign-request.sh POST /v1/sessions/ses_.../handoff "$body")"
# Any agent: find and pick up in one call
body='{"agent":"codex","query":"xyz","from":"claude"}'
curl -s localhost:4777/v1/pickup -H 'content-type: application/json' --data-binary "$body" \
  -H "authorization: $(printf '%s' "$body" | codeloops sign POST /v1/pickup --file -)" | jq -r .context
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
listings. Sessions are private to you by default; share one with everyone in the
tenant with `--shared`.

## Read next

| Topic | Guide |
| --- | --- |
| Data model, scoping, storage layout, API | [Architecture](docs/ARCHITECTURE.md) |
| Build, test, regenerate the spec and client | [Development](docs/DEVELOPMENT.md) |
| Why Bun + Effect instead of the full CAFE stack | [STACK.md](STACK.md) |
| Landing page: preview and deploy | [packages/web](packages/web/README.md) |
| Production: api.codeloops.ai server and tunnel | [Deploy](docs/DEPLOY.md) |
| Logs, trace ids, `--debug`, `codeloops doctor` | [Debugging](docs/DEBUGGING.md) |

## License

[MIT](LICENSE) © Mat Silva / SilvaByte
