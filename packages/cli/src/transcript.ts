import type { NewEntry } from "@codeloops/client"

const ROLES = new Set(["user", "assistant", "system", "tool"])
const KINDS = new Set(["message", "note", "tool", "event", "handoff", "pickup"])

const text = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    return value
  }
  // Content block arrays, as used by Claude and OpenAI style transcripts.
  if (Array.isArray(value)) {
    const parts = value
      .map((part) => (typeof part === "string" ? part : text((part as { text?: unknown })?.text)))
      .filter((part): part is string => part !== undefined)
    return parts.length > 0 ? parts.join("\n") : undefined
  }
  return undefined
}

/**
 * Turn one transcript record into an entry. The record is kept verbatim in
 * data, so nothing the source agent wrote is lost even when we only
 * understand part of it.
 */
export const toEntry = (record: unknown): NewEntry => {
  if (typeof record !== "object" || record === null) {
    return { content: String(record) }
  }
  const fields = record as Record<string, unknown>
  const message = (fields.message ?? {}) as Record<string, unknown>
  const role = fields.role ?? message.role
  const kind = fields.kind
  const content = text(fields.content) ?? text(message.content) ?? text(fields.text) ?? JSON.stringify(record)
  const entry: NewEntry = {
    content,
    data: record as NewEntry["data"],
    ...(typeof role === "string" && ROLES.has(role) ? { role: role as NewEntry["role"] } : {}),
    ...(typeof kind === "string" && KINDS.has(kind) ? { kind: kind as NewEntry["kind"] } : {}),
    ...(typeof fields.model === "string" ? { model: fields.model } : {}),
  }
  return entry
}

/** Parse a transcript: NDJSON/JSONL lines, a JSON array, or plain text as one entry. */
export const parseTranscript = (raw: string, name: string): NewEntry[] => {
  const trimmed = raw.trim()
  if (trimmed === "") {
    return []
  }
  if (/\.(ndjson|jsonl)$/i.test(name)) {
    return trimmed
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => toEntry(JSON.parse(line)))
  }
  if (/\.json$/i.test(name) || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown
    return (Array.isArray(parsed) ? parsed : [parsed]).map(toEntry)
  }
  return [{ kind: "note", content: raw }]
}
