/**
 * Per-client rate limits, applied before routing so abusive traffic never
 * reaches storage or argon2.
 *
 * Each rule is a token bucket: `capacity` requests at once, refilled evenly
 * over `per` milliseconds. Rules charge in one of three ways:
 *
 * - always: every matching request costs a token.
 * - success: a token is held while the request runs and refunded unless the
 *   response is 2xx, so typos and name conflicts are free but created tenants
 *   are not. Holding the token up front keeps concurrent bursts honest.
 * - failure: only responses with a matching status cost a token, for example
 *   401s from guessed API keys.
 *
 * Clients are keyed by IP address (IPv6 by /64, since one host usually owns the
 * whole prefix). Forwarding headers are trusted only from loopback peers, where
 * cloudflared or a local reverse proxy sits. Direct loopback requests with no
 * forwarding header are the operator's own machine and are not limited.
 */
import { isIP } from "node:net"

export type Charge = "always" | "success" | "failure"

/** capacity requests in a burst, refilled evenly over per milliseconds. */
export interface Limit {
  readonly capacity: number
  readonly per: number
}

export type RuleName = "requests" | "signup" | "signupCreated" | "signupGlobal" | "login" | "badKeys" | "accountWrites"

interface Rule {
  readonly name: RuleName
  /** What the client is doing too much of, for the 429 message. */
  readonly what: string
  readonly scope: "client" | "global"
  readonly charge: Charge
  readonly match: (method: string, path: string) => boolean
  readonly fails?: (status: number) => boolean
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const isAccountWrite = (method: string, path: string): boolean =>
  method === "POST" &&
  (path === "/v1/keys" ||
    path.startsWith("/v1/keys/") ||
    path === "/v1/users" ||
    path === "/v1/invites" ||
    path === "/v1/me/password")

const RULES: ReadonlyArray<Rule> = [
  { name: "requests", what: "requests", scope: "client", charge: "always", match: () => true },
  {
    name: "signup",
    what: "signup attempts",
    scope: "client",
    charge: "always",
    match: (method, path) => method === "POST" && path === "/v1/signup",
  },
  {
    name: "signupCreated",
    what: "new accounts",
    scope: "client",
    charge: "success",
    match: (method, path) => method === "POST" && path === "/v1/signup",
  },
  {
    name: "signupGlobal",
    what: "new accounts on this server",
    scope: "global",
    charge: "success",
    match: (method, path) => method === "POST" && path === "/v1/signup",
  },
  {
    name: "login",
    what: "login attempts",
    scope: "client",
    charge: "always",
    match: (method, path) => method === "POST" && path === "/v1/login",
  },
  {
    name: "badKeys",
    what: "requests with an invalid API key",
    scope: "client",
    charge: "failure",
    match: (_method, path) => path.startsWith("/v1/") && path !== "/v1/signup" && path !== "/v1/login",
    fails: (status) => status === 401,
  },
  {
    name: "accountWrites",
    what: "key, user, invite, and password changes",
    scope: "client",
    charge: "always",
    match: isAccountWrite,
  },
]

/**
 * Defaults: tight on account creation, loose on everything a signed-in agent
 * does. A person retrying a taken tenant name a few times is fine; a loop is not.
 */
export const DEFAULT_LIMITS: Readonly<Record<RuleName, Limit>> = {
  requests: { capacity: 600, per: MINUTE },
  signup: { capacity: 10, per: HOUR },
  signupCreated: { capacity: 5, per: DAY },
  signupGlobal: { capacity: 100, per: HOUR },
  login: { capacity: 20, per: 15 * MINUTE },
  badKeys: { capacity: 20, per: 15 * MINUTE },
  accountWrites: { capacity: 30, per: HOUR },
}

/** Override individual limits; false turns a rule off. */
export type LimitOverrides = Partial<Record<RuleName, Limit | false>>

export interface RateLimitOptions {
  readonly limits?: LimitOverrides
  /** Upper bound on tracked buckets. Full buckets are dropped first, then the oldest. */
  readonly maxBuckets?: number
  /** Injectable clock for tests. */
  readonly now?: () => number
}

interface Bucket {
  tokens: number
  at: number
  readonly limit: Limit
}

export interface Decision {
  /** Present when the request must be rejected: seconds until it would pass. */
  readonly retryAfter?: number
  readonly rule?: RuleName
  readonly what?: string
  /** Call with the response status once the request finishes. */
  readonly settle: (status: number) => void
  /** RateLimit-* headers for the tightest rule, if any rule matched. */
  readonly headers: () => Record<string, string>
}

const DEFAULT_MAX_BUCKETS = 100_000

export class RateLimiter {
  private readonly rules: ReadonlyArray<{ readonly rule: Rule; readonly limit: Limit }>
  private readonly buckets = new Map<string, Bucket>()
  private readonly maxBuckets: number
  private readonly now: () => number

  constructor(options: RateLimitOptions = {}) {
    const overrides = options.limits ?? {}
    this.rules = RULES.flatMap((rule) => {
      const limit = overrides[rule.name] ?? DEFAULT_LIMITS[rule.name]
      return limit === false || limit.capacity <= 0 ? [] : [{ rule, limit }]
    })
    this.maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS
    this.now = options.now ?? Date.now
  }

  /** Number of tracked buckets, for tests and diagnostics. */
  get size(): number {
    return this.buckets.size
  }

  /**
   * Check and charge every rule that matches. A rejected request charges
   * nothing, so a blocked client recovers at the normal refill rate.
   */
  check(client: string, method: string, path: string): Decision {
    const clock = this.now()
    const matched = this.rules
      .filter(({ rule }) => rule.match(method, path))
      .map(({ rule, limit }) => ({
        rule,
        bucket: this.bucket(rule.scope === "global" ? rule.name : `${rule.name}|${client}`, limit, clock),
      }))
    let blocked: { rule: Rule; wait: number } | undefined
    for (const { rule, bucket } of matched) {
      if (bucket.tokens < 1) {
        const wait = waitFor(bucket, 1)
        if (blocked === undefined || wait > blocked.wait) {
          blocked = { rule, wait }
        }
      }
    }
    const headers = () => rateHeaders(matched.map(({ bucket }) => bucket))
    if (blocked !== undefined) {
      return {
        retryAfter: Math.max(1, Math.ceil(blocked.wait / 1000)),
        rule: blocked.rule.name,
        what: blocked.rule.what,
        settle: () => {},
        headers,
      }
    }
    for (const { rule, bucket } of matched) {
      if (rule.charge !== "failure") {
        bucket.tokens -= 1
      }
    }
    return {
      settle: (status) => {
        for (const { rule, bucket } of matched) {
          if (rule.charge === "success" && (status < 200 || status >= 300)) {
            bucket.tokens = Math.min(bucket.limit.capacity, bucket.tokens + 1)
          } else if (rule.charge === "failure" && rule.fails?.(status)) {
            bucket.tokens = Math.max(0, bucket.tokens - 1)
          }
        }
      },
      headers,
    }
  }

  private bucket(key: string, limit: Limit, clock: number): Bucket {
    const found = this.buckets.get(key)
    if (found !== undefined) {
      refill(found, clock)
      return found
    }
    if (this.buckets.size >= this.maxBuckets) {
      this.evict(clock)
    }
    const bucket: Bucket = { tokens: limit.capacity, at: clock, limit }
    this.buckets.set(key, bucket)
    return bucket
  }

  /** Drop full buckets (they hold no state), then the oldest tenth if still over the bound. */
  private evict(clock: number): void {
    for (const [key, bucket] of this.buckets) {
      refill(bucket, clock)
      if (bucket.tokens >= bucket.limit.capacity) {
        this.buckets.delete(key)
      }
    }
    if (this.buckets.size >= this.maxBuckets) {
      let drop = Math.max(1, Math.ceil(this.maxBuckets / 10))
      for (const key of this.buckets.keys()) {
        if (drop-- <= 0) {
          break
        }
        this.buckets.delete(key)
      }
    }
  }
}

const rate = (limit: Limit): number => limit.capacity / limit.per

const refill = (bucket: Bucket, clock: number): void => {
  const elapsed = Math.max(0, clock - bucket.at)
  bucket.tokens = Math.min(bucket.limit.capacity, bucket.tokens + elapsed * rate(bucket.limit))
  bucket.at = clock
}

/** Milliseconds until the bucket holds `tokens` tokens. */
const waitFor = (bucket: Bucket, tokens: number): number => Math.max(0, (tokens - bucket.tokens) / rate(bucket.limit))

/** RateLimit-Limit, -Remaining, and -Reset (seconds until full) for the tightest bucket. */
const rateHeaders = (buckets: ReadonlyArray<Bucket>): Record<string, string> => {
  let tightest: Bucket | undefined
  for (const bucket of buckets) {
    if (tightest === undefined || bucket.tokens / bucket.limit.capacity < tightest.tokens / tightest.limit.capacity) {
      tightest = bucket
    }
  }
  if (tightest === undefined) {
    return {}
  }
  return {
    "ratelimit-limit": String(tightest.limit.capacity),
    "ratelimit-remaining": String(Math.max(0, Math.floor(tightest.tokens))),
    "ratelimit-reset": String(Math.ceil(waitFor(tightest, tightest.limit.capacity) / 1000)),
  }
}

const isLoopback = (address: string): boolean => {
  const ip = unmapV4(address)
  return ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."))
}

const unmapV4 = (address: string): string => {
  const lower = address.toLowerCase()
  return lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower
}

/** A forwarding header value, if it is a well formed address. */
const forwarded = (request: Request): string | undefined => {
  const cf = request.headers.get("cf-connecting-ip")?.trim()
  if (cf !== undefined && isIP(cf) !== 0) {
    return cf
  }
  // A proxy appends the address it saw, so the last entry is the one we can trust.
  const xff = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
  return xff !== undefined && isIP(xff) !== 0 ? xff : undefined
}

export interface ClientAddress {
  /** The client's address, or undefined when it cannot be known. */
  readonly ip: string | undefined
  /** A direct request from this machine, not relayed by a proxy. */
  readonly local: boolean
}

/**
 * Who is calling. cf-connecting-ip and x-forwarded-for are only believed when
 * the socket peer is loopback, so a remote caller cannot spoof them.
 */
export const clientAddress = (request: Request, peer: string | undefined): ClientAddress => {
  if (peer !== undefined && isLoopback(peer)) {
    const relayed = forwarded(request)
    return relayed === undefined ? { ip: unmapV4(peer), local: true } : { ip: unmapV4(relayed), local: false }
  }
  return { ip: peer === undefined ? undefined : unmapV4(peer), local: false }
}

/** The bucket key for an address: IPv4 as is, IPv6 by its /64 prefix. */
export const clientKey = (ip: string | undefined): string => {
  if (ip === undefined) {
    return "unknown"
  }
  if (isIP(ip) !== 6) {
    return ip
  }
  return `${expandV6(ip).slice(0, 4).join(":")}::/64`
}

const expandV6 = (ip: string): string[] => {
  const bare = ip.split("%")[0] ?? ip
  const [head = "", tail] = bare.split("::")
  const left = head === "" ? [] : head.split(":")
  const right = tail === undefined || tail === "" ? [] : tail.split(":")
  const fill = Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => "0")
  return [...left, ...fill, ...right].map((group) => (Number.parseInt(group, 16) || 0).toString(16))
}

export type PeerHandler = (request: Request, peer?: string) => Promise<Response>

/**
 * Wrap a fetch handler with rate limits. Rejected requests get a 429 with
 * the API's RateLimited error body and a Retry-After header.
 */
export const rateLimited =
  (handler: PeerHandler, limiter: RateLimiter): PeerHandler =>
  async (request, peer) => {
    const address = clientAddress(request, peer)
    if (address.local) {
      return handler(request, peer)
    }
    const decision = limiter.check(clientKey(address.ip), request.method, new URL(request.url).pathname)
    if (decision.retryAfter !== undefined) {
      return Response.json(
        { _tag: "RateLimited", message: `too many ${decision.what}; try again in ${human(decision.retryAfter)}` },
        { status: 429, headers: { "retry-after": String(decision.retryAfter), ...decision.headers() } },
      )
    }
    let response: Response
    try {
      response = await handler(request, peer)
    } catch (error) {
      decision.settle(500)
      throw error
    }
    decision.settle(response.status)
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(decision.headers())) {
      headers.set(name, value)
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

const human = (seconds: number): string => {
  if (seconds < 90) {
    return `${seconds} seconds`
  }
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 90) {
    return `${minutes} minutes`
  }
  return `${Math.ceil(minutes / 60)} hours`
}
