/**
 * What agents read about CodeLoops: the short instructions `connect` and
 * `prompt` print, and the full skill (`prompt --skill`, skills/codeloops/SKILL.md,
 * codeloops.ai/skill.md). Both come from here so they cannot drift.
 */

export interface Who {
  readonly tenant?: string
  readonly user?: string
  readonly agent?: string
}

/** The command list both texts share. */
const commands = (tenant: string, user: string, agent: string): string =>
  `- Connect once per tenant: \`codeloops connect --tenant ${tenant} --user ${user} --agent ${agent}\`
  If it asks for an invite code or password, ask the human for it and rerun with --invite or --password.
  Several tenants (for example personal and work)? Add \`--tenant <tenant>\` to commands, or set CODELOOPS_TENANT.
- Find earlier work: \`codeloops find "<topic>" [--from claude] [--project xyz]\`
- Pick a session up with full context: \`codeloops pickup "<topic or session id>" --agent ${agent}\`
  Read the printed briefing, then continue the work.
- Record progress: \`codeloops append <id> --agent ${agent} --role assistant "<what you did>"\`
- Before stopping, hand off: \`codeloops handoff <id> --agent ${agent} --to <next agent> --note "<state, next steps>"\`
- Save a brand new session: \`codeloops save --agent ${agent} --title "<title>" --project <p> --note "<handoff note>"\`
- Ad hoc questions: \`codeloops query '<jq filter>' --scope entries\`
`

/** Agent instructions for AGENTS.md or CLAUDE.md. Filled in with the connection when one is known. */
export const agentPrompt = (who: Who = {}): string => {
  const tenant = who.tenant ?? "<tenant>"
  const pinned =
    who.tenant === undefined
      ? ""
      : `This work belongs to tenant \`${tenant}\`: pass \`--tenant ${tenant}\` on every command (or set CODELOOPS_TENANT=${tenant}).\n`
  return `## CodeLoops (shared session history across agents)

Use the \`codeloops\` CLI to save and resume work across agents (Claude, Codex, Cursor, Grok, ...).
Always pass your own agent name with --agent (or set CODELOOPS_AGENT).
${pinned}
${commands(tenant, who.user ?? "<user>", who.agent ?? "<you>")}`
}

/** The heading agentPrompt starts with, used to avoid appending it to a file twice. */
export const PROMPT_HEADING = "## CodeLoops (shared session history across agents)"

/** The full agent skill, in the SKILL.md format Claude Code and other agents load. */
export const skill = (): string => `---
name: codeloops
description: Save, find, hand off, and pick up agent sessions with the codeloops CLI. Use when the human says pick up, hand off, save this session, continue what another agent started, asks what an agent did on a project, or mentions CodeLoops.
---

# CodeLoops

CodeLoops is the session layer for AI agents. Agents save their work (plan,
decisions, transcript, handoff note) to CodeLoops, and any other agent picks it
up. Sessions are append-only NDJSON. Nothing is captured in the background: save
only when the human asks or your instructions say to.

## Setup

1. Check for the CLI: \`codeloops --version\`. If it is missing, ask the human
   before installing: \`curl -fsSL https://codeloops.ai/install.sh | sh\`. If
   there is no build for this platform, stop and say so.
2. Ask the human for a tenant name and user name. Never invent them, and never
   use an example name like acme.
3. \`codeloops connect --tenant <tenant> --user <user> --agent <your agent name>\`
   If it prints a password "shown once", give it to the human to keep.
   If it asks for an invite code or password, ask the human. Never guess one.
4. \`codeloops doctor\`. Every check says ok when you are connected.

## Commands

${commands("<tenant>", "<user>", "<you>")}
\`codeloops help <command>\` prints flags and working examples for one command.

## Inner loop and finish gate

While working: \`append\` progress at meaningful steps (a decision, a finished
step, a failed approach and why).

Before you stop, every time:

- \`handoff\` with a note that says what is done, what is next, and open questions.
- Tell the human the session id and how another agent continues:
  "pick up <title> from CodeLoops".

## Do and do not

| Do | Not |
| --- | --- |
| Pass \`--agent <you>\` on every write. | Omit it and let the server guess. |
| Pass \`--tenant\` from the instructions in this repo. | Rely on the default profile in a work repo. |
| Ask the human for invites, passwords, and tenant names. | Invent one, or reuse an example. |
| Run \`pickup\`, then read the whole briefing. | Skim the summary and start coding. |
| Pipe long transcripts with \`--file -\`. | Shell-quote megabytes of text. |
| Write handoff notes that stand alone. | Write "see above". |
| Save only when asked or instructed. | Save in the background. |
| Leave secrets out of entries; they are stored as sent. | Paste API keys or passwords into a session. |

## Reference

- Agent guide: https://codeloops.ai/llms.txt
- CLI reference: https://codeloops.ai/cli.md
- REST API: https://api.codeloops.ai/docs.md and https://api.codeloops.ai/openapi.json
- Request signing: https://codeloops.ai/signing.md
`
