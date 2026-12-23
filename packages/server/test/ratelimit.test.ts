import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { formatApiKey } from "@codeloops/api/signing"
import { clientAddress, clientKey, fetchHandler, makeServices, RateLimiter } from "@codeloops/server"

import { randomPrivateKey, startServer, type TestServer, tempDir } from "../../../test/helpers.ts"

const request = (headers: Record<string, string> = {}) => new Request("http://codeloops.test/health", { headers })

describe("client address", () => {
  test("forwarding headers are ignored from remote peers, so they cannot be spoofed", () => {
    const spoofed = request({ "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "198.51.100.2" })
    expect(clientAddress(spoofed, "203.0.113.9")).toEqual({ ip: "203.0.113.9", local: false })
  })

  test("a loopback proxy is believed: cf-connecting-ip first, else the last x-forwarded-for hop", () => {
    expect(clientAddress(request({ "cf-connecting-ip": "198.51.100.1" }), "127.0.0.1")).toEqual({
      ip: "198.51.100.1",
      local: false,
    })
    const chain = request({ "x-forwarded-for": "10.9.9.9, 198.51.100.7" })
    expect(clientAddress(chain, "::1")).toEqual({ ip: "198.51.100.7", local: false })
  })

  test("direct loopback requests are local; malformed headers do not count as relayed", () => {
    expect(clientAddress(request(), "127.0.0.1")).toEqual({ ip: "127.0.0.1", local: true })
    expect(clientAddress(request({ "cf-connecting-ip": "not an ip" }), "::ffff:127.0.0.1")).toEqual({
      ip: "127.0.0.1",
      local: true,
    })
    expect(clientAddress(request(), undefined)).toEqual({ ip: undefined, local: false })
  })

  test("IPv6 clients share a bucket per /64; IPv4-mapped addresses are plain IPv4", () => {
    expect(clientKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64")
    expect(clientKey("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64")
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64")
    expect(clientKey(clientAddress(request(), "::ffff:203.0.113.4").ip)).toBe("203.0.113.4")
    expect(clientKey(undefined)).toBe("unknown")
  })
})

describe("token buckets", () => {
  const clock = () => {
    let at = 1_000_000
    return {
      now: () => at,
      advance: (ms: number) => {
        at += ms
      },
    }
  }

  test("a burst passes, the next request waits, and refill lets it through", () => {
    const time = clock()
    const limiter = new RateLimiter({ now: time.now, limits: { requests: { capacity: 3, per: 3_000 } } })
    for (let i = 0; i < 3; i++) {
      expect(limiter.check("a", "GET", "/v1/me").retryAfter).toBeUndefined()
    }
    const blocked = limiter.check("a", "GET", "/v1/me")
    expect(blocked).toMatchObject({ retryAfter: 1, rule: "requests" })
    expect(limiter.check("b", "GET", "/v1/me").retryAfter).toBeUndefined()
    time.advance(1_000)
    expect(limiter.check("a", "GET", "/v1/me").retryAfter).toBeUndefined()
  })

  test("success-charged rules refund failures, so name conflicts are free", () => {
    const limiter = new RateLimiter({ limits: { signup: false, signupCreated: { capacity: 2, per: 60_000 } } })
    for (let i = 0; i < 10; i++) {
      limiter.check("a", "POST", "/v1/signup").settle(409)
    }
    limiter.check("a", "POST", "/v1/signup").settle(201)
    limiter.check("a", "POST", "/v1/signup").settle(201)
    expect(limiter.check("a", "POST", "/v1/signup")).toMatchObject({ rule: "signupCreated" })
  })

  test("concurrent requests hold their token, so a burst cannot overshoot", () => {
    const limiter = new RateLimiter({ limits: { signup: false, signupCreated: { capacity: 2, per: 60_000 } } })
    const inflight = [1, 2, 3].map(() => limiter.check("a", "POST", "/v1/signup"))
    expect(inflight.map((decision) => decision.retryAfter === undefined)).toEqual([true, true, false])
  })

  test("failure-charged rules only cost on the failing status", () => {
    const limiter = new RateLimiter({ limits: { badKeys: { capacity: 2, per: 60_000 } } })
    for (let i = 0; i < 5; i++) {
      limiter.check("a", "GET", "/v1/me").settle(200)
    }
    limiter.check("a", "GET", "/v1/me").settle(401)
    limiter.check("a", "GET", "/v1/me").settle(401)
    expect(limiter.check("a", "GET", "/v1/me")).toMatchObject({ rule: "badKeys" })
  })

  test("tracked buckets stay bounded under many distinct clients", () => {
    const limiter = new RateLimiter({ maxBuckets: 100 })
    for (let i = 0; i < 1_000; i++) {
      limiter.check(`10.0.${Math.floor(i / 256)}.${i % 256}`, "GET", "/health")
    }
    expect(limiter.size).toBeLessThanOrEqual(100)
  })
})

describe("rate limits over HTTP", () => {
  let server: TestServer
  const from = (ip: string) => ({ "cf-connecting-ip": ip })
  const signup = (tenant: string, ip: string) =>
    server.call("POST", "/v1/signup", { body: { tenant, user: "mat", password: "correct horse" }, headers: from(ip) })

  beforeAll(async () => {
    server = await startServer({ signup: "open" })
  })

  afterAll(async () => {
    await server.stop()
  })

  test("a signup loop from one address stops after a few tenants; typos and conflicts do not count", async () => {
    const ip = "198.51.100.10"
    expect((await signup("taken", "198.51.100.99")).status).toBe(201)
    for (let i = 0; i < 3; i++) {
      expect((await signup("taken", ip)).status).toBe(409)
    }
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push((await signup(`squat-${i}`, ip)).status)
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429])
    const limited = await signup("squat-9", ip)
    expect(limited.status).toBe(429)
    expect(limited.body).toMatchObject({ _tag: "RateLimited" })
    expect((limited.body as { message: string }).message).toMatch(/too many (new accounts|signup attempts); try again/)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)
    expect(limited.headers.get("ratelimit-remaining")).toBe("0")
    expect(limited.headers.get("x-request-id")).not.toBeNull()
    expect(await server.services.directory.hasTenant("squat-5")).toBe(false)
  })

  test("other addresses and the operator's own machine are unaffected", async () => {
    expect((await signup("neighbor", "198.51.100.11")).status).toBe(201)
    for (let i = 0; i < 8; i++) {
      const local = await server.call("POST", "/v1/signup", {
        body: { tenant: `local-${i}`, user: "mat", password: "correct horse" },
      })
      expect(local.status).toBe(201)
    }
  })

  test("repeated signup attempts are capped even when every one fails", async () => {
    const ip = "198.51.100.12"
    const statuses: number[] = []
    for (let i = 0; i < 11; i++) {
      statuses.push((await signup("taken", ip)).status)
    }
    expect(statuses.slice(0, 10).every((status) => status === 409)).toBe(true)
    expect(statuses[10]).toBe(429)
  })

  test("guessing API keys gets an address blocked", async () => {
    const headers = from("198.51.100.13")
    const statuses: number[] = []
    for (let i = 0; i < 21; i++) {
      // Well-formed keys that the server never issued, so each request is signed but unknown.
      const guess = formatApiKey({ keyId: `tok_${`guess${i}`.padEnd(24, "0")}`, privateKey: randomPrivateKey() })
      statuses.push((await server.call("GET", "/v1/me", { token: guess, headers })).status)
    }
    expect(statuses.slice(0, 20).every((status) => status === 401)).toBe(true)
    expect(statuses[20]).toBe(429)
  })

  test("successful responses carry RateLimit headers", async () => {
    const health = await server.call("GET", "/health", { headers: from("198.51.100.14") })
    expect(health.status).toBe(200)
    expect(health.headers.get("ratelimit-limit")).toBe("600")
    expect(Number(health.headers.get("ratelimit-remaining"))).toBe(599)
  })
})

describe("configuration", () => {
  test("a spoofed cf-connecting-ip from a remote peer does not escape its limit", async () => {
    const dataDir = await tempDir()
    const services = makeServices(dataDir, {
      rateLimit: { requests: { capacity: 2, per: 60_000 } },
    })
    const { handler, dispose } = fetchHandler(services)
    try {
      const statuses: number[] = []
      for (let i = 0; i < 3; i++) {
        const spoofed = request({ "cf-connecting-ip": `198.51.100.${i}` })
        statuses.push((await handler(spoofed, "203.0.113.9")).status)
      }
      expect(statuses).toEqual([200, 200, 429])
    } finally {
      await dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  test("rateLimit: false turns limits off", async () => {
    const dataDir = await tempDir()
    const services = makeServices(dataDir, { rateLimit: false })
    const { handler, dispose } = fetchHandler(services)
    try {
      for (let i = 0; i < 5; i++) {
        const response = await handler(request(), "203.0.113.9")
        expect(response.status).toBe(200)
        expect(response.headers.get("ratelimit-limit")).toBeNull()
      }
    } finally {
      await dispose()
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})
