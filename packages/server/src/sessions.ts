import {
  type CreateSession,
  type Entry,
  Forbidden,
  type Handoff,
  type ListStatus,
  type NewEntry,
  NotFound,
  type Pickup,
  type Principal,
  type QueryScope,
  type Session,
  type UpdateSession,
} from "@codeloops/api"

import { renderContext } from "./context.ts"
import { newEntryId, newSessionId, now, SESSION_ID } from "./ids.ts"
import type { Layout } from "./layout.ts"
import { KeyedMutex } from "./mutex.ts"
import { appendLines, parseLines, readText, touch } from "./ndjson.ts"

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type SessionMeta = Pick<Session, "title" | "project" | "summary" | "tags" | "visibility" | "status">

/** Lines of registry.ndjson. Current session state is the fold of these events. */
export type RegistryEvent =
  | {
      readonly v: 1
      readonly op: "create"
      readonly at: string
      readonly by: string
      readonly id: string
      readonly tenant: string
      readonly owner: string
      readonly agent: string
      readonly session: SessionMeta
    }
  | {
      readonly v: 1
      readonly op: "update"
      readonly at: string
      readonly by: string
      readonly id: string
      readonly patch: Partial<SessionMeta>
    }

interface TenantState {
  readonly sessions: Map<string, Mutable<Session>>
  readonly events: RegistryEvent[]
}

export interface ListFilter {
  readonly q?: string
  readonly project?: string
  readonly agent?: string
  readonly tag?: string
  readonly owner?: string
  readonly status?: ListStatus
  readonly limit?: number
}

export interface PickupOptions {
  readonly agent: string
  readonly maxEntries?: number
}

export interface FindOptions extends PickupOptions {
  readonly query?: string
  readonly project?: string
  readonly from?: string
}

const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 500
const DEFAULT_PAGE = 500
const MAX_PAGE = 5_000
const DEFAULT_PICKUP_ENTRIES = 200
const CANDIDATES = 5

/** Visible means same tenant, and either the caller owns it or it is shared with the tenant. */
export const canRead = (principal: Principal, session: Session): boolean =>
  session.tenant === principal.tenant && (session.owner === principal.user || session.visibility === "tenant")

/** Every reader may append. Only the owner or a tenant admin may change metadata. */
export const canEdit = (principal: Principal, session: Session): boolean =>
  canRead(principal, session) && (session.owner === principal.user || principal.role === "admin")

const notFound = (id: string) => new NotFound({ message: `session ${id} not found` })

const clean = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

/**
 * The session registry. All reads and writes are scoped to the caller's
 * tenant, which always comes from the authenticated principal and never from
 * request input. Files are append-only: there is no code path that rewrites
 * or removes a line.
 */
export class SessionStore {
  private readonly tenants = new Map<string, Promise<TenantState>>()
  private readonly locks = new KeyedMutex()

  constructor(private readonly layout: Layout) {}

  async create(principal: Principal, input: CreateSession): Promise<Session> {
    const tenant = await this.tenant(principal.tenant)
    const id = newSessionId()
    const at = now()
    const meta: SessionMeta = clean({
      title: input.title,
      project: input.project,
      summary: input.summary,
      tags: input.tags ?? [],
      visibility: input.visibility ?? "private",
      status: "open" as const,
    })
    const event: RegistryEvent = {
      v: 1,
      op: "create",
      at,
      by: principal.user,
      id,
      tenant: principal.tenant,
      owner: principal.user,
      agent: input.agent,
      session: meta,
    }
    await this.locks.run(`registry:${principal.tenant}`, async () => {
      await touch(this.layout.sessionLog(principal.tenant, id))
      await appendLines(this.layout.registry(principal.tenant), [event])
    })
    tenant.events.push(event)
    tenant.sessions.set(id, fromCreate(event))
    if (input.entries !== undefined && input.entries.length > 0) {
      await this.append(principal, id, input.agent, input.entries)
    }
    return snapshot(this.visible(tenant, principal, id))
  }

  async list(principal: Principal, filter: ListFilter = {}): Promise<Session[]> {
    const ranked = await this.rank(principal, filter)
    const limit = Math.min(Math.max(1, filter.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT)
    return ranked.slice(0, limit).map(snapshot)
  }

  async get(principal: Principal, id: string): Promise<Session> {
    return snapshot(this.visible(await this.tenant(principal.tenant), principal, id))
  }

  async update(principal: Principal, id: string, patch: UpdateSession): Promise<Session> {
    const tenant = await this.tenant(principal.tenant)
    const session = this.visible(tenant, principal, id)
    if (!canEdit(principal, session)) {
      throw new Forbidden({ message: "only the owner or a tenant admin can change session metadata" })
    }
    const event: RegistryEvent = { v: 1, op: "update", at: now(), by: principal.user, id, patch: clean({ ...patch }) }
    await this.locks.run(`registry:${principal.tenant}`, () =>
      appendLines(this.layout.registry(principal.tenant), [event]),
    )
    tenant.events.push(event)
    applyUpdate(session, event)
    return snapshot(session)
  }

  async append(
    principal: Principal,
    id: string,
    agent: string,
    entries: ReadonlyArray<NewEntry>,
    extra: { readonly to?: string } = {},
  ): Promise<{ session: Session; entries: Entry[] }> {
    const tenant = await this.tenant(principal.tenant)
    this.visible(tenant, principal, id)
    const written = await this.locks.run(`log:${principal.tenant}/${id}`, async () => {
      const session = this.visible(tenant, principal, id)
      const at = now()
      const lines: Entry[] = entries.map((entry, index) =>
        clean({
          id: newEntryId(),
          session: id,
          seq: session.entryCount + index + 1,
          at,
          author: principal.user,
          agent,
          kind: entry.kind ?? "message",
          role: entry.role,
          content: entry.content,
          model: entry.model,
          sourceId: entry.sourceId,
          sourceAt: entry.sourceAt,
          to: extra.to,
          data: entry.data,
        }),
      )
      await appendLines(this.layout.sessionLog(principal.tenant, id), lines)
      for (const line of lines) {
        applyEntry(session, line)
      }
      return lines
    })
    return { session: snapshot(this.visible(tenant, principal, id)), entries: written }
  }

  async entries(
    principal: Principal,
    id: string,
    page: { readonly after?: number; readonly limit?: number } = {},
  ): Promise<{ entries: Entry[]; next?: number }> {
    const all = await this.readEntries(principal, id)
    const after = page.after ?? 0
    const limit = Math.min(Math.max(1, page.limit ?? DEFAULT_PAGE), MAX_PAGE)
    const rest = all.filter((entry) => entry.seq > after)
    const slice = rest.slice(0, limit)
    const last = slice.at(-1)
    return rest.length > limit && last !== undefined ? { entries: slice, next: last.seq } : { entries: slice }
  }

  /** The session log exactly as stored. */
  async rawLog(principal: Principal, id: string): Promise<string> {
    this.visible(await this.tenant(principal.tenant), principal, id)
    return readText(this.layout.sessionLog(principal.tenant, id))
  }

  async handoff(
    principal: Principal,
    id: string,
    request: { readonly agent: string; readonly note: string; readonly to?: string },
  ): Promise<Session> {
    const result = await this.append(
      principal,
      id,
      request.agent,
      [{ kind: "handoff", content: request.note }],
      request.to === undefined ? {} : { to: request.to },
    )
    return result.session
  }

  async pickup(principal: Principal, id: string, options: PickupOptions, candidates: Session[] = []): Promise<Pickup> {
    const session = await this.get(principal, id)
    const all = await this.readEntries(principal, id)
    const max = options.maxEntries ?? DEFAULT_PICKUP_ENTRIES
    const entries = max === 0 ? [] : all.slice(-max)
    const truncated = entries.length < all.length
    const context = renderContext({ session, entries, truncated, total: all.length, agent: options.agent })
    const after = await this.append(principal, id, options.agent, [
      { kind: "pickup", content: `Picked up by ${options.agent}.` },
    ])
    return clean({
      session: after.session,
      handoff: session.handoff,
      entries,
      truncated,
      context,
      candidates,
    })
  }

  /** "Pick up my XYZ session from Claude": best visible open match, plus runners-up. */
  async findAndPickup(principal: Principal, options: FindOptions): Promise<Pickup> {
    const ranked = await this.rank(
      principal,
      clean({
        q: options.query,
        project: options.project,
        agent: options.from,
        status: "open" as const,
      }),
    )
    const [best, ...rest] = ranked
    if (best === undefined) {
      throw new NotFound({ message: "no visible open session matches that search" })
    }
    return this.pickup(principal, best.id, options, rest.slice(0, CANDIDATES).map(snapshot))
  }

  /** Records a jq filter runs over. Only what the caller can read is included. */
  async records(principal: Principal, scope: QueryScope, ids?: ReadonlyArray<string>): Promise<unknown[]> {
    const tenant = await this.tenant(principal.tenant)
    const selected =
      ids === undefined
        ? [...tenant.sessions.values()].filter((session) => canRead(principal, session))
        : ids.map((id) => this.visible(tenant, principal, id))
    if (scope === "sessions") {
      return selected.map(snapshot)
    }
    if (scope === "registry") {
      const allowed = new Set(selected.map((session) => session.id))
      return tenant.events.filter((event) => allowed.has(event.id))
    }
    const out: Entry[] = []
    for (const session of selected) {
      out.push(...(await this.readEntries(principal, session.id)))
    }
    return out
  }

  private async rank(principal: Principal, filter: ListFilter): Promise<Mutable<Session>[]> {
    const tenant = await this.tenant(principal.tenant)
    const status = filter.status ?? "open"
    const project = filter.project?.toLowerCase()
    const candidates = [...tenant.sessions.values()].filter(
      (session) =>
        canRead(principal, session) &&
        (status === "all" || session.status === status) &&
        (filter.agent === undefined || session.agents.includes(filter.agent)) &&
        (filter.tag === undefined || session.tags.includes(filter.tag)) &&
        (filter.owner === undefined || session.owner === filter.owner) &&
        (project === undefined || (session.project ?? "").toLowerCase().includes(project)),
    )
    const byRecency = (a: Session, b: Session) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)
    const terms = tokenize(filter.q)
    if (terms.length === 0) {
      return candidates.sort(byRecency)
    }
    const scored: { session: Mutable<Session>; score: number }[] = []
    for (const session of candidates) {
      const score = await this.score(principal, session, terms)
      if (score > 0) {
        scored.push({ session, score })
      }
    }
    return scored.sort((a, b) => b.score - a.score || byRecency(a.session, b.session)).map((item) => item.session)
  }

  /** Every term must match. Metadata hits outrank transcript hits. */
  private async score(principal: Principal, session: Session, terms: string[]): Promise<number> {
    const meta = [
      session.id,
      session.title,
      session.project,
      session.summary,
      session.tags.join(" "),
      session.agents.join(" "),
      session.handoff?.note,
    ]
      .filter((part) => part !== undefined)
      .join("\n")
      .toLowerCase()
    const metaHits = terms.filter((term) => meta.includes(term))
    if (metaHits.length === terms.length) {
      return terms.length * 3
    }
    const content = (await this.readEntries(principal, session.id))
      .map((entry) => entry.content)
      .join("\n")
      .toLowerCase()
    let score = metaHits.length * 3
    for (const term of terms) {
      if (!meta.includes(term)) {
        if (!content.includes(term)) {
          return 0
        }
        score += 1
      }
    }
    return score
  }

  private async readEntries(principal: Principal, id: string): Promise<Entry[]> {
    this.visible(await this.tenant(principal.tenant), principal, id)
    const path = this.layout.sessionLog(principal.tenant, id)
    return parseLines(await readText(path), path) as Entry[]
  }

  private visible(tenant: TenantState, principal: Principal, id: string): Mutable<Session> {
    const session = SESSION_ID.test(id) ? tenant.sessions.get(id) : undefined
    if (session === undefined || !canRead(principal, session)) {
      throw notFound(id)
    }
    return session
  }

  private tenant(name: string): Promise<TenantState> {
    let loading = this.tenants.get(name)
    if (loading === undefined) {
      loading = this.load(name)
      this.tenants.set(name, loading)
      loading.catch(() => this.tenants.delete(name))
    }
    return loading
  }

  private async load(name: string): Promise<TenantState> {
    const registry = this.layout.registry(name)
    const events = parseLines(await readText(registry), registry) as RegistryEvent[]
    const sessions = new Map<string, Mutable<Session>>()
    for (const event of events) {
      if (event.op === "create") {
        sessions.set(event.id, fromCreate(event))
      } else {
        const session = sessions.get(event.id)
        if (session !== undefined) {
          applyUpdate(session, event)
        }
      }
    }
    for (const session of sessions.values()) {
      const path = this.layout.sessionLog(name, session.id)
      for (const entry of parseLines(await readText(path), path) as Entry[]) {
        applyEntry(session, entry)
      }
    }
    return { sessions, events }
  }
}

const tokenize = (q: string | undefined): string[] =>
  (q ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0)

const fromCreate = (event: Extract<RegistryEvent, { op: "create" }>): Mutable<Session> => ({
  id: event.id,
  tenant: event.tenant,
  owner: event.owner,
  ...event.session,
  tags: [...event.session.tags],
  agent: event.agent,
  agents: [event.agent],
  createdAt: event.at,
  updatedAt: event.at,
  entryCount: 0,
})

const applyUpdate = (session: Mutable<Session>, event: Extract<RegistryEvent, { op: "update" }>): void => {
  Object.assign(session, event.patch)
  session.updatedAt = maxTime(session.updatedAt, event.at)
}

const applyEntry = (session: Mutable<Session>, entry: Entry): void => {
  session.entryCount = Math.max(session.entryCount, entry.seq)
  session.updatedAt = maxTime(session.updatedAt, entry.at)
  if (!session.agents.includes(entry.agent)) {
    session.agents = [...session.agents, entry.agent]
  }
  if (entry.kind === "handoff") {
    const handoff: Handoff = clean({
      seq: entry.seq,
      at: entry.at,
      from: entry.agent,
      to: entry.to,
      note: entry.content,
    })
    session.handoff = handoff
  }
}

const maxTime = (a: string, b: string): string => (a > b ? a : b)

const snapshot = (session: Session): Session => structuredClone(session)
