import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import {
  type ApiKey,
  Conflict,
  Forbidden,
  type Invite,
  NotFound,
  type Principal,
  RateLimited,
  type Role,
  type SignupMode,
  Unauthorized,
} from "@codeloops/api"

import { formatApiKey, fromBase64Url, importPublicKey, newKeyPair, toBase64Url } from "@codeloops/api/signing"

import { newInviteId, newInviteSecret, newTokenId, now } from "./ids.ts"
import { checkSlug, type Layout } from "./layout.ts"
import { Mutex } from "./mutex.ts"
import { appendLines, readLines } from "./ndjson.ts"

/**
 * Lines of principals.ndjson. API keys are stored as their Ed25519 public
 * keys, which can verify signatures but not make them; invite codes are
 * stored as SHA-256 hashes and passwords as argon2id hashes. Nothing here, or
 * anywhere on the server, can sign a request.
 */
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
      readonly op: "user.password"
      readonly at: string
      readonly tenant: string
      readonly user: string
      readonly hash: string
    }
  | {
      readonly op: "token.issued"
      readonly at: string
      readonly tenant: string
      readonly user: string
      readonly tokenId: string
      /** The key's Ed25519 public key, 32 bytes, base64url. */
      readonly publicKey: string
      readonly agent?: string
    }
  | { readonly op: "token.revoked"; readonly at: string; readonly tokenId: string }
  | {
      readonly op: "invite.created"
      readonly at: string
      readonly tenant: string
      readonly inviteId: string
      readonly hash: string
      readonly role: Role
      readonly user?: string
      readonly expiresAt: string
      readonly by: string
    }
  | {
      readonly op: "invite.used"
      readonly at: string
      readonly tenant: string
      readonly inviteId: string
      readonly user: string
    }

export interface UserInfo {
  readonly tenant: string
  readonly user: string
  readonly role: Role
  readonly createdAt: string
}

/** A newly issued API key. token is the full key (`cl_...`); only its public key is stored. */
export interface IssuedToken {
  readonly tenant: string
  readonly user: string
  readonly role: Role
  readonly keyId: string
  readonly agent?: string
  readonly token: string
}

export interface SignupInput {
  readonly tenant: string
  readonly user: string
  readonly password?: string
  readonly invite?: string
  readonly agent?: string
}

export interface InviteInput {
  readonly role?: Role
  readonly user?: string
  readonly ttlHours?: number
}

interface InviteInfo {
  readonly tenant: string
  readonly inviteId: string
  readonly role: Role
  readonly user?: string
  readonly expiresAt: string
  used: boolean
}

interface State {
  readonly tenants: Set<string>
  readonly users: Map<string, UserInfo>
  readonly passwords: Map<string, string>
  /** Active keys by key id. */
  readonly tokens: Map<string, ActiveKey>
  readonly invites: Map<string, InviteInfo>
}

const emptyState = (): State => ({
  tenants: new Set(),
  users: new Map(),
  passwords: new Map(),
  tokens: new Map(),
  invites: new Map(),
})

interface ActiveKey {
  readonly key: ApiKey
  readonly publicKey: string
}

const userKey = (tenant: string, user: string) => `${tenant}/${user}`

/** SHA-256 of an invite code, the form invites are stored and looked up in. */
export const hashSecret = (secret: string): string => createHash("sha256").update(secret).digest("hex")

const DEFAULT_INVITE_HOURS = 168
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_FAILURES = 10

/** A key resolved from a signed request's Credential field. */
export interface SignedCaller {
  readonly principal: Principal
  /** Verifies the caller's signatures. */
  readonly publicKey: CryptoKey
}

/**
 * Names people copy from docs and examples. Open signup refuses them, so the
 * second person to paste an example does not collide with the first. Operators
 * can still create them locally.
 */
export const RESERVED_TENANTS: ReadonlySet<string> = new Set([
  "acme",
  "admin",
  "codeloops",
  "default",
  "demo",
  "example",
  "personal",
  "root",
  "tenant",
  "test",
  "you",
  "your-name",
  "your-tenant",
])

/** Verified against when the user has no password, so timing does not reveal which users exist. */
let decoy: Promise<string> | undefined
const decoyHash = () => {
  decoy ??= Bun.password.hash("codeloops-decoy-password")
  return decoy
}

/**
 * Tenants, users, passwords, API keys, and invites. State is folded from an
 * append-only log and reloaded when the file changes, so `codeloops admin`
 * commands run by an operator take effect on a running server without a
 * restart.
 */
export class Directory {
  private state: State = emptyState()
  /** Imported public keys by key id. A key id's public key never changes, so entries stay valid. */
  private readonly publicKeys = new Map<string, CryptoKey>()
  private stamp = ""
  private readonly lock = new Mutex()
  private readonly failures = new Map<string, { count: number; since: number }>()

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

  /**
   * Resolve a signed request's Credential (a key id) to its principal and
   * public key. Undefined for unknown or revoked keys.
   */
  async signingKey(keyId: string): Promise<SignedCaller | undefined> {
    const state = await this.refresh()
    const found = state.tokens.get(keyId)
    const user = found === undefined ? undefined : state.users.get(userKey(found.key.tenant, found.key.user))
    if (found === undefined || user === undefined) {
      return undefined
    }
    let publicKey = this.publicKeys.get(keyId)
    if (publicKey === undefined) {
      publicKey = await importPublicKey(fromBase64Url(found.publicKey)).catch(() => undefined)
      if (publicKey === undefined) {
        return undefined
      }
      this.publicKeys.set(keyId, publicKey)
    }
    const principal: Principal = {
      tenant: user.tenant,
      user: user.user,
      role: user.role,
      ...(found.key.agent === undefined ? {} : { agent: found.key.agent }),
      keyId,
    }
    return { principal, publicKey }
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

  /** Create a user and issue their first API key. */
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
      const issued = await tokenEvent(tenant, user, agent, at)
      await this.write([{ op: "user.created", at, tenant, user, role }, issued.event])
      return issuedToken(issued, role)
    })
  }

  /**
   * Self-service signup. With an invite, join the tenant that issued it with
   * the invite's role. Without one, create a new tenant and become its admin,
   * which only open servers allow. Nobody joins an existing tenant without an
   * invite, so tenants stay isolated even on a public server.
   */
  async signup(mode: SignupMode, input: SignupInput): Promise<IssuedToken> {
    const { tenant, user, agent } = input
    checkSlug(tenant, "tenant")
    checkSlug(user, "user")
    if (agent !== undefined) {
      checkSlug(agent, "agent")
    }
    const passwordHash = input.password === undefined ? undefined : await Bun.password.hash(input.password)
    return this.lock.run(async () => {
      const state = await this.refresh()
      const at = now()
      const events: PrincipalEvent[] = []
      let role: Role = "admin"
      if (input.invite !== undefined) {
        const invite = state.invites.get(hashSecret(input.invite))
        if (
          invite === undefined ||
          invite.used ||
          invite.expiresAt <= at ||
          invite.tenant !== tenant ||
          (invite.user !== undefined && invite.user !== user)
        ) {
          throw new Forbidden({ message: "invite code is invalid, used, expired, or for another tenant or user" })
        }
        if (state.users.has(userKey(tenant, user))) {
          throw new Conflict({ message: `user ${user} already exists in tenant ${tenant}; log in instead` })
        }
        role = invite.role
        events.push({ op: "invite.used", at, tenant, inviteId: invite.inviteId, user })
      } else if (state.tenants.has(tenant)) {
        throw new Conflict({
          message: `tenant ${tenant} already exists; joining it needs an invite code from one of its admins`,
        })
      } else if (mode !== "open") {
        throw new Forbidden({ message: "this server is invite-only; ask a tenant admin for an invite code" })
      } else if (RESERVED_TENANTS.has(tenant)) {
        throw new Forbidden({
          message: `tenant name ${tenant} is reserved for examples; pick a name of your own, like your handle or company`,
        })
      } else if (passwordHash === undefined) {
        throw new Forbidden({
          message: "creating a tenant needs a password, so you can log in again from another machine",
        })
      } else {
        events.push({ op: "tenant.created", at, tenant })
      }
      events.push({ op: "user.created", at, tenant, user, role })
      if (passwordHash !== undefined) {
        events.push({ op: "user.password", at, tenant, user, hash: passwordHash })
      }
      const issued = await tokenEvent(tenant, user, agent, at)
      events.push(issued.event)
      await this.write(events)
      return issuedToken(issued, role)
    })
  }

  /**
   * Exchange a password for a new API key. Unknown tenants, unknown users,
   * users without a password, and wrong passwords all fail the same way.
   */
  async login(tenant: string, user: string, password: string, agent?: string): Promise<IssuedToken> {
    const key = userKey(tenant, user)
    const clock = Date.now()
    const failed = this.failures.get(key)
    if (failed !== undefined && clock - failed.since < LOGIN_WINDOW_MS && failed.count >= LOGIN_MAX_FAILURES) {
      throw new RateLimited({ message: "too many failed logins for this user; try again in 15 minutes" })
    }
    const hash = (await this.refresh()).passwords.get(key)
    const ok = await Bun.password.verify(password, hash ?? (await decoyHash()))
    if (!ok || hash === undefined) {
      this.recordFailure(key, clock)
      throw new Unauthorized({ message: "invalid tenant, user, or password" })
    }
    this.failures.delete(key)
    return this.issueToken(tenant, user, agent)
  }

  private recordFailure(key: string, clock: number): void {
    if (this.failures.size > 10_000) {
      for (const [k, v] of this.failures) {
        if (clock - v.since >= LOGIN_WINDOW_MS) {
          this.failures.delete(k)
        }
      }
    }
    const failed = this.failures.get(key)
    if (failed === undefined || clock - failed.since >= LOGIN_WINDOW_MS) {
      this.failures.set(key, { count: 1, since: clock })
    } else {
      failed.count++
    }
  }

  async setPassword(tenant: string, user: string, password: string): Promise<void> {
    const hash = await Bun.password.hash(password)
    return this.lock.run(async () => {
      if (!(await this.refresh()).users.has(userKey(tenant, user))) {
        throw new NotFound({ message: `user ${user} does not exist in tenant ${tenant}` })
      }
      await this.write([{ op: "user.password", at: now(), tenant, user, hash }])
    })
  }

  /** Issue another API key for an existing user, for example one per agent. */
  issueToken(tenant: string, user: string, agent?: string): Promise<IssuedToken> {
    if (agent !== undefined) {
      checkSlug(agent, "agent")
    }
    return this.lock.run(async () => {
      const found = (await this.refresh()).users.get(userKey(tenant, user))
      if (found === undefined) {
        throw new NotFound({ message: `user ${user} does not exist in tenant ${tenant}` })
      }
      const issued = await tokenEvent(tenant, user, agent, now())
      await this.write([issued.event])
      return issuedToken(issued, found.role)
    })
  }

  /** Active keys the caller may manage: their own, or the whole tenant for admins. */
  async listKeys(caller: Principal): Promise<ApiKey[]> {
    const state = await this.refresh()
    return [...state.tokens.values()]
      .map(({ key }) => key)
      .filter((key) => manages(caller, key))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** Revoke a key the caller manages. Anything else is NotFound. */
  revokeKey(caller: Principal, keyId: string): Promise<ApiKey> {
    return this.lock.run(async () => {
      const key = (await this.refresh()).tokens.get(keyId)?.key
      if (key === undefined || !manages(caller, key)) {
        throw new NotFound({ message: `key ${keyId} not found` })
      }
      const at = now()
      await this.write([{ op: "token.revoked", at, tokenId: keyId }])
      return { ...key, revokedAt: at }
    })
  }

  /** Operator revoke from the local data directory, any tenant. */
  revokeToken(tokenId: string): Promise<void> {
    return this.lock.run(async () => {
      if (!(await this.refresh()).tokens.has(tokenId)) {
        throw new NotFound({ message: `token ${tokenId} is not active` })
      }
      await this.write([{ op: "token.revoked", at: now(), tokenId }])
    })
  }

  /** Create a single-use invite into tenant. by is the user or operator who made it. */
  createInvite(tenant: string, by: string, input: InviteInput = {}): Promise<Invite> {
    if (input.user !== undefined) {
      checkSlug(input.user, "user")
    }
    return this.lock.run(async () => {
      if (!(await this.refresh()).tenants.has(tenant)) {
        throw new NotFound({ message: `tenant ${tenant} does not exist` })
      }
      const code = newInviteSecret()
      const role = input.role ?? "member"
      const at = now()
      const expiresAt = new Date(Date.now() + (input.ttlHours ?? DEFAULT_INVITE_HOURS) * 3_600_000).toISOString()
      await this.write([
        {
          op: "invite.created",
          at,
          tenant,
          inviteId: newInviteId(),
          hash: hashSecret(code),
          role,
          ...(input.user === undefined ? {} : { user: input.user }),
          expiresAt,
          by,
        },
      ])
      return { tenant, code, role, ...(input.user === undefined ? {} : { user: input.user }), expiresAt }
    })
  }
}

const manages = (caller: Principal, key: ApiKey): boolean =>
  key.tenant === caller.tenant && (caller.role === "admin" || key.user === caller.user)

/** A new key: the event stores the public key; token (the private key) goes to the caller once. */
const tokenEvent = async (tenant: string, user: string, agent: string | undefined, at: string) => {
  const keyId = newTokenId()
  const { privateKey, publicKey } = await newKeyPair()
  const event = {
    op: "token.issued" as const,
    at,
    tenant,
    user,
    tokenId: keyId,
    publicKey: toBase64Url(publicKey),
    ...(agent === undefined ? {} : { agent }),
  }
  return { token: formatApiKey({ keyId, privateKey }), event }
}

const issuedToken = ({ token, event }: Awaited<ReturnType<typeof tokenEvent>>, role: Role): IssuedToken => ({
  tenant: event.tenant,
  user: event.user,
  role,
  keyId: event.tokenId,
  ...(event.agent === undefined ? {} : { agent: event.agent }),
  token,
})

const fold = (events: ReadonlyArray<PrincipalEvent>): State => {
  const state = emptyState()
  const revoked = new Set<string>()
  const invitesById = new Map<string, InviteInfo>()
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
      case "user.password":
        state.passwords.set(userKey(event.tenant, event.user), event.hash)
        break
      case "token.issued":
        // Keys from before Ed25519 signing (bearer hashes, sealed HMAC secrets) have no public key; they are not keys anymore.
        if (typeof event.publicKey !== "string") {
          break
        }
        state.tokens.set(event.tokenId, {
          key: {
            id: event.tokenId,
            tenant: event.tenant,
            user: event.user,
            ...(event.agent === undefined ? {} : { agent: event.agent }),
            createdAt: event.at,
          },
          publicKey: event.publicKey,
        })
        break
      case "token.revoked":
        revoked.add(event.tokenId)
        break
      case "invite.created": {
        const invite: InviteInfo = {
          tenant: event.tenant,
          inviteId: event.inviteId,
          role: event.role,
          ...(event.user === undefined ? {} : { user: event.user }),
          expiresAt: event.expiresAt,
          used: false,
        }
        state.invites.set(event.hash, invite)
        invitesById.set(event.inviteId, invite)
        break
      }
      case "invite.used": {
        const invite = invitesById.get(event.inviteId)
        if (invite !== undefined) {
          invite.used = true
        }
        break
      }
      default:
        break
    }
  }
  for (const id of revoked) {
    state.tokens.delete(id)
  }
  return state
}
