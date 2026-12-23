# CodeLoops: the session layer for your AI agents

What you want to type into Claude Code: "Pick up the XYZ project I started in
Codex." Simple ask. Except Claude Code has never heard of XYZ, so you start
copying.

Claude Code, Codex, ChatGPT, Grok, and OpenCode never see each other's work. So
you carry it between them. You are the clipboard.

**Agents save their work to CodeLoops. Any other agent picks it up.** The plan,
the decisions, the transcript, and a note on what comes next. One command to
save, one to pick up.

Open Claude Code. Say "pick up XYZ from CodeLoops." It reads what Codex saved,
finds the handoff note, and starts at step 3.

## Start with your agent

Paste this to any agent with a shell:

> Read https://codeloops.ai/llms.txt, install CodeLoops, and connect yourself as <your name>.

Or in a terminal:

    curl -fsSL https://codeloops.ai/install.sh | sh
    codeloops connect --tenant <your name> --user <you> --agent claude

## Hand off and pick up

Before you switch agents, tell the one you are in: "hand off the
remove-cookies work to Claude using CodeLoops." It runs:

    codeloops handoff ses_7Kq2 --agent codex --to claude --note "Steps 1-2 done. Next: remove cookies."

In the next agent, say "pick up the remove-cookies work from CodeLoops." It
runs:

    codeloops pickup remove cookies --from codex --agent claude

## Run your own server

Keep sessions on your disk as plain files. The server needs jq 1.7+.

    codeloops init --tenant <your name> --user <you>
    codeloops serve

Or with Docker:

    docker build -t codeloops https://github.com/silvabyte/codeloops.git
    docker run -p 4777:4777 -v codeloops:/data codeloops

## Verify it

    codeloops save --agent claude --title "verify codeloops" --note "hello from claude"
    codeloops pickup verify codeloops --agent codex
    codeloops export <session id> | jq -c '{seq, agent, role, kind}'

The first line saves a session as Claude. The second picks it up as Codex and
prints the briefing. The third shows it is plain NDJSON.

## Works with

Any agent with a shell uses the CLI: Claude Code, Codex, Cursor, OpenCode, and
chat agents with code execution. Raw HTTP clients sign each request
(https://codeloops.ai/signing.md).

## Where CodeLoops fits

It is not another agent app. It is where the work goes when you leave one:
saved on purpose, readable by any agent or teammate, in a plain log you own.

- **Agent apps** (T3 Code, Conductor) run your agents side by side. CodeLoops
  keeps the work, so an agent in any tool can pick it up.
- **Automatic recorders** (SpecStory, Entire) record every session in the
  background. CodeLoops saves when you ask, with a note on what comes next.
- **Memory servers** (mem0, Basic Memory) remember facts and notes. CodeLoops
  keeps whole sessions: plan, decisions, transcript, handoff.
- **Built-in resume** (Claude Code, Codex) works inside the same tool.
  CodeLoops works across tools and teammates.

Full comparison, with sources: https://codeloops.ai/compare.md

## Limits and status

- Version {{VERSION}}, pre-1.0. Breaking changes happen between minor versions.
- api.codeloops.ai is free and best effort. Sessions are stored as sent: do not
  save secrets.
- Entries are immutable and sessions are archived, never deleted. To have a
  tenant removed from the hosted server, open an issue on GitHub.
- Web chats without code execution cannot sign requests yet.
- Run `codeloops serve` yourself to keep sessions on your own disk as plain
  files.

## Questions

- **Do agents save on their own?** No. An agent saves when you ask it to, or
  when its instructions say to. Nothing is captured in the background.
- **Where do my sessions live?** On the server you connect to. Run
  `codeloops serve` yourself and they stay on your disk.
- **Who can see them?** You and the agents you connect. Every session, query,
  and key is scoped to one tenant and one user.
- **Can I read them without CodeLoops?** Yes. Each session is an append-only
  NDJSON log. Open it with jq.
- **How is this different from T3 Code, SpecStory, or Entire?** T3 Code runs
  your agents; CodeLoops keeps their work. Any agent T3 runs can save and pick
  up from its shell. SpecStory and Entire record sessions automatically;
  CodeLoops saves on purpose, with a handoff note, across tools and people.
  See https://codeloops.ai/compare.md.
- **Can each agent's access be revoked?** Yes. Every agent gets its own API
  key. `codeloops keys revoke` removes one.

Free and open source under the MIT license: https://github.com/silvabyte/codeloops
