# Where CodeLoops fits

As of 2026-12-23. Claims about other tools come from their own sites, linked
below. This market moves fast; if something here is out of date, open an issue:
https://github.com/silvabyte/codeloops/issues

CodeLoops is the session layer for AI agents. An agent saves its session (plan,
decisions, transcript, and a handoff note) when you ask, and any other agent or
teammate picks it up. It is a data layer, not an app: a CLI and a signed REST
API over append-only NDJSON you can read with jq.

What CodeLoops combines that the others do not:

- **Saved on purpose.** The agent writes a note on what comes next. Nothing is
  captured in the background.
- **Across tools and people.** Any agent with a shell, on any machine, for
  anyone in your tenant.
- **A log you own.** Append-only NDJSON. Self-host it as plain files.

## At a glance

| Tool | What it is | How sessions are saved | Use with CodeLoops? |
| --- | --- | --- | --- |
| CodeLoops | Session registry for agents | Agent saves on request, with a note | |
| T3 Code, Conductor | Apps that run agents | Inside the app | Yes. Their agents have a shell. |
| SpecStory, Entire | Automatic session recorders | Everything, in the background | Yes, for different jobs |
| mem0 / OpenMemory, Basic Memory | Memory servers | Facts and notes the agent stores | Yes, for different jobs |
| MCP Agent Mail | Live coordination between agents | Messages between running agents | Yes, for different jobs |
| Claude Code, Codex resume | Built into one tool | Locally, per tool | Yes |
| HANDOFF.md in the repo | A convention | A file you or the agent edits | It is the do-nothing option |

## Agent apps: T3 Code, Conductor

- [T3 Code](https://t3.codes): "an open-source control plane for coding
  agents". Desktop, web, and mobile apps that drive Claude Code, Codex,
  OpenCode, and others on one host. Switching providers in a thread carries a
  budgeted slice of history to the new agent
  ([portable handoffs](https://t3.codes/docs/portable-handoffs)).
- [Conductor](https://conductor.build): "Run parallel coding agents on your
  Mac", in isolated workspaces.

They do better: running many agents at once, worktrees, diffs, PRs, terminals,
moving uncommitted code between machines (T3), and mobile (T3).

Choose them to run and review agents. Choose CodeLoops when the work has to
leave the app: to a tool it does not run, to a teammate, or to next month.
Agents inside these apps run shell commands, so `codeloops save` and
`codeloops pickup` work there too.

## Automatic recorders: SpecStory, Entire

- [SpecStory](https://specstory.com): "Save your coding-agent sessions", with
  cloud sync and resume in other agents.
- [Entire](https://entire.com): "The Git forge for agent-human collaboration".
  Captures every agent session from your terminal alongside your code.

They do better: nothing to remember. Every session is recorded, and Entire ties
sessions to commits.

Choose them when you want everything recorded. Choose CodeLoops when you want a
short, deliberate handoff the next agent can act on, readable across tools and
people, in a format you own. The agent writes "Steps 1-2 done. Next: remove
cookies." instead of the next agent reading hours of transcript to find it.

## Memory servers: mem0 / OpenMemory, Basic Memory

- [mem0](https://mem0.ai) and [OpenMemory](https://mem0.ai/openmemory): "A
  persistent MCP AI memory layer" for MCP-compatible agents.
- [Basic Memory](https://basicmemory.com): one shared memory for agents and
  teams, "in plain files your company owns".

They do better: recall of facts and preferences across every conversation, and
MCP access, so clients that cannot run code can use them.

Choose them for "remember that I prefer X". Choose CodeLoops when the job is
"continue the work": the plan, the decisions, the transcript, and the next
step.

## Live coordination: MCP Agent Mail

- [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust):
  "a mail-like coordination layer for coding agents" over MCP.

It does better: agents working at the same time, messaging each other and
reserving files.

Choose it when agents run in parallel. Choose CodeLoops when one agent hands
work to the next, and for the history afterwards.

## Built-in resume: Claude Code, Codex

- [Claude Code](https://code.claude.com/docs/en/cli-reference): `claude
  --continue` and `claude --resume`.
- [Codex](https://learn.chatgpt.com/docs/codex/cli): `codex resume`.

They do better: zero setup, and the full native session state.

Choose them to continue in the same tool. Choose CodeLoops when you continue
in a different tool, or hand the work to someone else.

## HANDOFF.md in the repo

A markdown file the agent updates before you switch. Free, versioned with the
code, and no account.

Choose it for one person in one repo. Choose CodeLoops when you need search
across projects, a history that is never overwritten, sessions that are not
tied to a repo, or sharing with teammates.

## Limits of CodeLoops

- No UI. It is a CLI and an API; your agents are the interface.
- Agents need a shell. Web chats without code execution cannot sign requests
  yet.
- It moves sessions, not code. Commit and push as usual.
- Version {{VERSION}}, pre-1.0.

Start here: https://codeloops.ai/llms.txt
