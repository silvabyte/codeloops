import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import { Conflict, NotFound, type Principal, type Role } from "@codeloops/api"

import { newTokenId, newTokenSecret, now } from "./ids.ts"
import { checkSlug, type Layout } from "./layout.ts"
import { Mutex } from "./mutex.ts"
import { appendLines, readLines } from "./ndjson.ts"

/** Lines of principals.ndjson. Tokens are stored as SHA-256 hashes only. */
type PrincipalEvent =
  | { readonly op: "tenant.created"; readonly at: string; readonly tenant: string }
  | {
      readonly op: "user.created"
      readonly at: string
      readonly tenant: string
      readonly user: string
      readonly role: Role
    }
  | {
      readonly op: "token.issued"
      readonly at: string
      readonly tenant: string
      readonly user: string
      readonly tokenId: string
      readonly hash: string
      readonly agent?: string
    }
  | { readonly op: "token.revoked"; readonly at: string; readonly tokenId: string }

export interface UserInfo {
  readonly tenant: string
  readonly user: string
  readonly role: Role
  readonly createdAt: string
}

export interface IssuedToken {
  readonly tenant: string
  readonly user: string
  readonly role: Role
  readonly tokenId: string
  readonly token: string
}

interface TokenInfo {
  readonly tenant: string
  readonly user: string
  readonly tokenId: string
  readonly agent?: string
}

interface State {
  readonly tenants: Set<string>
  readonly users: Map<string, UserInfo>
  readonly tokens: Map<string, TokenInfo>
}

const userKey = (tenant: string, user: string) => `${tenant}/${user}`

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex")

/**
 * Tenants, users, and tokens. State is folded from an append-only log and
 * reloaded when the file changes, so `codeloops admin` commands run by an
 * operator take effect on a running server without a restart.
 */
export class Directory {
  private state: State = { tenants: new Set(), users: new Map(), tokens: new Map() }
  private stamp = ""
  private readonly lock = new Mutex()

  constructor(private readonly layout: Layout) {}

  private async refresh(): Promise<State> {
    const path = this.layout.principals()
    const info = await stat(path).catch(() => undefined)
    const stamp = info === undefined ? "missing" : `${info.size}:${info.mtimeMs}`
    if (stamp !== this.stamp) {
      this.state = fold((await readLines(path)) as PrincipalEvent[])
      this.stamp = stamp
    }
    return this.state
  }

  private async write(events: PrincipalEvent[]): Promise<void> {
    await appendLines(this.layout.principals(), events)
    this.stamp = ""
  }

  async authenticate(token: string): Promise<Principal | undefined> {
    const state = await this.refresh()
    const found = state.tokens.get(hashToken(token))
    if (found === undefined) {
      return undefined
    }
    const user = state.users.get(userKey(found.tenant, found.user))
    if (user === undefined) {
      return undefined
    }
    return found.agent === undefined
      ? { tenant: user.tenant, user: user.user, role: user.role }
      : { tenant: user.tenant, user: user.user, role: user.role, agent: found.agent }
  }

  async hasTenant(tenant: string): Promise<boolean> {
    return (await this.refresh()).tenants.has(tenant)
  }

  async listTenants(): Promise<string[]> {
    return [...(await this.refresh()).tenants].sort()
  }

  async listUsers(tenant: string): Promise<UserInfo[]> {
    const state = await this.refresh()
    return [...state.users.values()]
      .filter((user) => user.tenant === tenant)
      .sort((a, b) => a.user.localeCompare(b.user))
  }

  createTenant(tenant: string): Promise<void> {
    checkSlug(tenant, "tenant")
    return this.lock.run(async () => {
      if ((await this.refresh()).tenants.has(tenant)) {
        throw new Conflict({ message: `tenant ${tenant} already exists` })
      }
      await this.write([{ op: "tenant.created", at: now(), tenant }])
    })
  }

  /** Create a user and issue their first token. */
  createUser(tenant: string, user: string, role: Role, agent?: string): Promise<IssuedToken> {
    checkSlug(user, "user")
    if (agent !== undefined) {
      checkSlug(agent, "agent")
    }
    return this.lock.run(async () => {
      const state = await this.refresh()
      if (!state.tenants.has(tenant)) {
        throw new NotFound({ message: `tenant ${tenant} does not exist` })
      }
      if (state.users.has(userKey(tenant, user))) {
        throw new Conflict({ message: `user ${user} already exists in tenant ${tenant}` })
      }
      const at = now()
      const issued = tokenEvent(tenant, user, agent, at)
      await this.write([{ op: "user.created", at, tenant, user, role }, issued.event])
      return { tenant, user, role, tokenId: issued.event.tokenId, token: issued.token }
    })
  }

  /** Issue another token for an existing user, for example one per agent. */
  issueToken(tenant: string, user: string, agent?: string): Promise<IssuedToken> {
    if (agent !== undefined) {
      checkSlug(agent, "agent")
    }
    return this.lock.run(async () => {
      const found = (await this.refresh()).users.get(userKey(tenant, user))
      if (found === undefined) {
        throw new NotFound({ message: `user ${user} does not exist in tenant ${tenant}` })
      }
      const issued = tokenEvent(tenant, user, agent, now())
      await this.write([issued.event])
      return { tenant, user, role: found.role, tokenId: issued.event.tokenId, token: issued.token }
    })
  }

  revokeToken(tokenId: string): Promise<void> {
    return this.lock.run(async () => {
      const state = await this.refresh()
      const known = [...state.tokens.values()].some((token) => token.tokenId === tokenId)
      if (!known) {
        throw new NotFound({ message: `token ${tokenId} is not active` })
      }
      await this.write([{ op: "token.revoked", at: now(), tokenId }])
    })
  }
}

const tokenEvent = (tenant: string, user: string, agent: string | undefined, at: string) => {
  const token = newTokenSecret()
  const event = {
    op: "token.issued" as const,
    at,
    tenant,
    user,
    tokenId: newTokenId(),
    hash: hashToken(token),
    ...(agent === undefined ? {} : { agent }),
  }
  return { token, event }
}

const fold = (events: ReadonlyArray<PrincipalEvent>): State => {
  const state: State = { tenants: new Set(), users: new Map(), tokens: new Map() }
  const revoked = new Set<string>()
  for (const event of events) {
    switch (event.op) {
      case "tenant.created":
        state.tenants.add(event.tenant)
        break
      case "user.created":
        state.users.set(userKey(event.tenant, event.user), {
          tenant: event.tenant,
          user: event.user,
          role: event.role,
          createdAt: event.at,
        })
        break
      case "token.issued":
        state.tokens.set(event.hash, {
          tenant: event.tenant,
          user: event.user,
          tokenId: event.tokenId,
          ...(event.agent === undefined ? {} : { agent: event.agent }),
        })
        break
      case "token.revoked":
        revoked.add(event.tokenId)
        break
      default:
        break
    }
  }
  for (const [hash, token] of state.tokens) {
    if (revoked.has(token.tokenId)) {
      state.tokens.delete(hash)
    }
  }
  return state
}
