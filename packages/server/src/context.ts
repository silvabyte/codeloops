import type { Entry, Session } from "@codeloops/api"

export interface ContextInput {
  readonly session: Session
  readonly entries: ReadonlyArray<Entry>
  readonly truncated: boolean
  readonly total: number
  readonly agent: string
}

const speaker = (entry: Entry): string => {
  if (entry.kind === "message") {
    return `${entry.role ?? "message"} (${entry.agent})`
  }
  if (entry.kind === "handoff") {
    return `handoff from ${entry.agent}${entry.to === undefined ? "" : ` to ${entry.to}`}`
  }
  return `${entry.kind} (${entry.agent})`
}

/**
 * Markdown briefing for the agent picking a session up. It is plain text on
 * purpose: any agent on any platform can paste it into a prompt.
 */
export const renderContext = ({ session, entries, truncated, total, agent }: ContextInput): string => {
  const lines: string[] = [`# CodeLoops session: ${session.title}`, ""]
  lines.push(`- Session: ${session.id}`)
  if (session.project !== undefined) {
    lines.push(`- Project: ${session.project}`)
  }
  lines.push(`- Owner: ${session.owner} (tenant ${session.tenant})`)
  lines.push(`- Agents so far: ${session.agents.join(", ")}`)
  lines.push(`- Started: ${session.createdAt}, last activity: ${session.updatedAt}`)
  if (session.tags.length > 0) {
    lines.push(`- Tags: ${session.tags.join(", ")}`)
  }
  lines.push(
    `- Entries: ${total}${truncated ? ` (showing the latest ${entries.length}; page older ones with GET /v1/sessions/${session.id}/entries)` : ""}`,
  )
  lines.push("")
  lines.push(
    `You are ${agent}, continuing this session. When you make progress, append it with \`codeloops append ${session.id} --agent ${agent} "<what you did>"\` (or POST /v1/sessions/${session.id}/entries), and leave a handoff note before you stop.`,
  )
  if (session.handoff !== undefined) {
    const { handoff } = session
    lines.push("", `## Handoff note from ${handoff.from}${handoff.to === undefined ? "" : ` to ${handoff.to}`}`, "")
    lines.push(`_${handoff.at}_`, "", handoff.note)
  }
  if (session.summary !== undefined && session.summary !== "") {
    lines.push("", "## Summary", "", session.summary)
  }
  lines.push("", "## Transcript", "")
  if (entries.length === 0) {
    lines.push("_No entries yet._")
  }
  for (const entry of entries) {
    lines.push(`### #${entry.seq} ${speaker(entry)} at ${entry.sourceAt ?? entry.at}`, "", entry.content, "")
  }
  return `${lines.join("\n").trimEnd()}\n`
}
