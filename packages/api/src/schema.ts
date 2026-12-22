import * as Schema from "effect/Schema"

/**
 * Domain schemas shared by the server, the generated OpenAPI spec, and every
 * client. Field names here are the on-disk NDJSON field names too, so a jq
 * filter written against the API works against the files on disk.
 */

const slug = (identifier: string, description: string) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
    Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
  ).annotate({ identifier, description })

export const TenantId = slug("TenantId", "Tenant slug. Lowercase letters, digits, dot, dash, underscore.")
export const UserId = slug("UserId", "User slug, unique within a tenant.")
export const AgentName = slug(
  "AgentName",
  "Agent or platform that wrote an entry, for example claude, codex, cursor, grok, chatgpt, opencode.",
)

export const SessionId = Schema.String.check(Schema.isPattern(/^ses_[0-9a-z]{16,40}$/)).annotate({
  identifier: "SessionId",
  description: "Session id, for example ses_01jg2x3k4m5n6p7q8r9s.",
})

export const EntryId = Schema.String.check(Schema.isPattern(/^ent_[0-9a-z]{16,40}$/)).annotate({
  identifier: "EntryId",
})

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max))
const Title = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))
const Tag = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))
const Tags = Schema.Array(Tag).check(Schema.isMaxLength(32))
const Timestamp = Schema.String.annotate({ description: "ISO 8601 timestamp (UTC)." })

export const Role = Schema.Literals(["admin", "member"]).annotate({ identifier: "Role" })

export const Visibility = Schema.Literals(["private", "tenant"]).annotate({
  identifier: "Visibility",
  description: "private: owner only. tenant: every user in the tenant can read and append.",
})

export const SessionStatus = Schema.Literals(["open", "archived"]).annotate({
  identifier: "SessionStatus",
  description: "Sessions are never hard deleted. Archive hides them from default listings.",
})

export const EntryKind = Schema.Literals(["message", "note", "tool", "event", "handoff", "pickup"]).annotate({
  identifier: "EntryKind",
})

export const MessageRole = Schema.Literals(["user", "assistant", "system", "tool"]).annotate({
  identifier: "MessageRole",
})

export const Principal = Schema.Struct({
  tenant: TenantId,
  user: UserId,
  role: Role,
  agent: Schema.optionalKey(AgentName),
}).annotate({ identifier: "Principal", description: "The caller resolved from the bearer token." })

export const Handoff = Schema.Struct({
  seq: Schema.Int,
  at: Timestamp,
  from: AgentName,
  to: Schema.optionalKey(AgentName),
  note: Schema.String,
}).annotate({ identifier: "Handoff", description: "The latest handoff note on a session." })

export const Session = Schema.Struct({
  id: SessionId,
  tenant: TenantId,
  owner: UserId,
  title: Schema.String,
  project: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  tags: Schema.Array(Schema.String),
  visibility: Visibility,
  status: SessionStatus,
  agent: AgentName,
  agents: Schema.Array(AgentName),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  entryCount: Schema.Int,
  handoff: Schema.optionalKey(Handoff),
}).annotate({ identifier: "Session", description: "Current state of a session, folded from the registry log." })

export const NewEntry = Schema.Struct({
  kind: Schema.optionalKey(EntryKind),
  role: Schema.optionalKey(MessageRole),
  content: Text(1_000_000),
  model: Schema.optionalKey(Text(200)),
  sourceId: Schema.optionalKey(Text(500)),
  sourceAt: Schema.optionalKey(Timestamp),
  data: Schema.optionalKey(Schema.Json),
}).annotate({
  identifier: "NewEntry",
  description: "An entry to append. kind defaults to message. data holds the original source payload, stored verbatim.",
})

export const Entry = Schema.Struct({
  id: EntryId,
  session: SessionId,
  seq: Schema.Int,
  at: Timestamp,
  author: UserId,
  agent: AgentName,
  kind: EntryKind,
  role: Schema.optionalKey(MessageRole),
  content: Schema.String,
  model: Schema.optionalKey(Schema.String),
  sourceId: Schema.optionalKey(Schema.String),
  sourceAt: Schema.optionalKey(Timestamp),
  to: Schema.optionalKey(AgentName),
  data: Schema.optionalKey(Schema.Json),
}).annotate({ identifier: "Entry", description: "One line of a session NDJSON log. Immutable once written." })

export const CreateSession = Schema.Struct({
  title: Title,
  agent: AgentName,
  project: Schema.optionalKey(Text(200)),
  summary: Schema.optionalKey(Text(20_000)),
  tags: Schema.optionalKey(Tags),
  visibility: Schema.optionalKey(Visibility),
  entries: Schema.optionalKey(Schema.Array(NewEntry).check(Schema.isMaxLength(5_000))),
}).annotate({ identifier: "CreateSession" })

export const UpdateSession = Schema.Struct({
  title: Schema.optionalKey(Title),
  project: Schema.optionalKey(Text(200)),
  summary: Schema.optionalKey(Text(20_000)),
  tags: Schema.optionalKey(Tags),
  visibility: Schema.optionalKey(Visibility),
  status: Schema.optionalKey(SessionStatus),
}).annotate({ identifier: "UpdateSession", description: "Metadata patch. Recorded as a new registry line." })

export const AppendEntries = Schema.Struct({
  agent: AgentName,
  entries: Schema.Array(NewEntry).check(Schema.isMinLength(1), Schema.isMaxLength(5_000)),
}).annotate({ identifier: "AppendEntries" })

export const Appended = Schema.Struct({
  session: Session,
  entries: Schema.Array(Entry),
}).annotate({ identifier: "Appended" })

export const SessionList = Schema.Struct({
  sessions: Schema.Array(Session),
}).annotate({ identifier: "SessionList" })

export const EntryPage = Schema.Struct({
  entries: Schema.Array(Entry),
  next: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "EntryPage", description: "next is the seq to pass as after for the following page." })

export const HandoffRequest = Schema.Struct({
  agent: AgentName,
  note: Text(100_000).check(Schema.isMinLength(1)),
  to: Schema.optionalKey(AgentName),
}).annotate({
  identifier: "HandoffRequest",
  description: "agent is the agent handing off. note is what the next agent needs to continue.",
})

export const PickupRequest = Schema.Struct({
  agent: AgentName,
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }))),
}).annotate({ identifier: "PickupRequest" })

export const FindAndPickup = Schema.Struct({
  agent: AgentName,
  query: Schema.optionalKey(Text(500)),
  project: Schema.optionalKey(Text(200)),
  from: Schema.optionalKey(AgentName),
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }))),
}).annotate({
  identifier: "FindAndPickup",
  description: "Resolve the best matching visible session and pick it up in one call.",
})

export const Pickup = Schema.Struct({
  session: Session,
  handoff: Schema.optionalKey(Handoff),
  entries: Schema.Array(Entry),
  truncated: Schema.Boolean,
  context: Schema.String,
  candidates: Schema.Array(Session),
}).annotate({
  identifier: "Pickup",
  description:
    "Everything an agent needs to continue a session. context is a Markdown briefing ready to paste into a prompt.",
})

export const QueryScope = Schema.Literals(["sessions", "entries", "registry"]).annotate({ identifier: "QueryScope" })

export const QueryRequest = Schema.Struct({
  filter: Text(4_000).check(Schema.isMinLength(1)),
  scope: QueryScope,
  sessions: Schema.optionalKey(Schema.Array(SessionId).check(Schema.isMaxLength(500))),
  slurp: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "QueryRequest",
  description:
    "Run a jq filter over the NDJSON records the caller can see. scope picks the input stream: sessions (folded state), entries (session log lines), or registry (raw registry events). slurp passes one array instead of a stream.",
})

export const QueryResult = Schema.Struct({
  results: Schema.Array(Schema.Json),
}).annotate({ identifier: "QueryResult" })

export const CreateUser = Schema.Struct({
  user: UserId,
  role: Schema.optionalKey(Role),
  agent: Schema.optionalKey(AgentName),
}).annotate({ identifier: "CreateUser" })

export const IssuedToken = Schema.Struct({
  tenant: TenantId,
  user: UserId,
  role: Role,
  token: Schema.String,
}).annotate({ identifier: "IssuedToken", description: "The token is shown once. Only its hash is stored." })

export const UserRecord = Schema.Struct({
  tenant: TenantId,
  user: UserId,
  role: Role,
  createdAt: Timestamp,
}).annotate({ identifier: "UserRecord" })

export const UserList = Schema.Struct({ users: Schema.Array(UserRecord) }).annotate({ identifier: "UserList" })

export const Health = Schema.Struct({ ok: Schema.Boolean, version: Schema.String }).annotate({ identifier: "Health" })

export type Principal = typeof Principal.Type
export type Session = typeof Session.Type
export type Entry = typeof Entry.Type
export type NewEntry = typeof NewEntry.Type
export type Handoff = typeof Handoff.Type
export type CreateSession = typeof CreateSession.Type
export type UpdateSession = typeof UpdateSession.Type
export type Pickup = typeof Pickup.Type
export type QueryScope = typeof QueryScope.Type
export type Role = typeof Role.Type
