import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { Pickup, Session } from "@codeloops/api"

import { addUser, startServer, type TestServer } from "../../../test/helpers.ts"

let server: TestServer
let acmeAdmin: string
let acmeMember: string
let acmeOther: string
let globex: string

beforeAll(async () => {
  server = await startServer()
  acmeAdmin = await addUser(server.services, "acme", "alice", "admin")
  acmeMember = await addUser(server.services, "acme", "bob")
  acmeOther = await addUser(server.services, "acme", "carol")
  globex = await addUser(server.services, "globex", "alice", "admin")
})

afterAll(() => server.stop())

const create = async (token: string, body: Record<string, unknown>): Promise<Session> => {
  const response = await server.call("POST", "/v1/sessions", { token, body })
  expect(response.status).toBe(201)
  return response.body as Session
}

const ids = async (token: string, query = "status=all") =>
  ((await server.call("GET", `/v1/sessions?${query}`, { token })).body as { sessions: Session[] }).sessions.map(
    (session) => session.id,
  )

describe("tenant isolation", () => {
  test("a tenant cannot see, read, append to, query, or pick up another tenant's sessions", async () => {
    const secret = await create(acmeAdmin, {
      title: "Acme secret roadmap",
      agent: "claude",
      visibility: "tenant",
      entries: [{ content: "acme-only-detail" }],
    })
    // Same user slug in another tenant is a different principal.
    expect(await ids(globex)).not.toContain(secret.id)
    expect(await ids(globex, "q=roadmap")).toEqual([])
    for (const [method, path, body] of [
      ["GET", `/v1/sessions/${secret.id}`, undefined],
      ["GET", `/v1/sessions/${secret.id}/entries`, undefined],
      ["GET", `/v1/sessions/${secret.id}/ndjson`, undefined],
      ["PATCH", `/v1/sessions/${secret.id}`, { title: "pwned" }],
      ["POST", `/v1/sessions/${secret.id}/entries`, { agent: "grok", entries: [{ content: "x" }] }],
      ["POST", `/v1/sessions/${secret.id}/handoff`, { agent: "grok", note: "x" }],
      ["POST", `/v1/sessions/${secret.id}/pickup`, { agent: "grok" }],
    ] as const) {
      const response = await server.call(method, path, { token: globex, body })
      // 404, not 403: other tenants cannot even confirm the id exists.
      expect(response.status).toBe(404)
    }
    const query = await server.call("POST", "/v1/query", {
      token: globex,
      body: { scope: "entries", filter: ".content" },
    })
    expect(query.body).toEqual({ results: [] })
    const targeted = await server.call("POST", "/v1/query", {
      token: globex,
      body: { scope: "entries", filter: ".content", sessions: [secret.id] },
    })
    expect(targeted.status).toBe(404)
    const pickup = await server.call("POST", "/v1/pickup", { token: globex, body: { agent: "grok", query: "roadmap" } })
    expect(pickup.status).toBe(404)

    const unchanged = await server.call("GET", `/v1/sessions/${secret.id}`, { token: acmeAdmin })
    expect((unchanged.body as Session).title).toBe("Acme secret roadmap")
    expect((unchanged.body as Session).entryCount).toBe(1)
  })

  test("tenants are separate directories on disk", async () => {
    await create(globex, { title: "Globex work", agent: "codex" })
    expect((await readdir(join(server.dataDir, "tenants"))).sort()).toEqual(["acme", "globex"])
  })
})

describe("user scoping within a tenant", () => {
  test("private sessions are visible only to their owner, even to tenant admins", async () => {
    const mine = await create(acmeMember, { title: "Bob private notes", agent: "cursor" })
    expect(await ids(acmeMember)).toContain(mine.id)
    expect(await ids(acmeAdmin)).not.toContain(mine.id)
    expect(await ids(acmeOther)).not.toContain(mine.id)
    expect((await server.call("GET", `/v1/sessions/${mine.id}`, { token: acmeOther })).status).toBe(404)
    expect((await server.call("GET", `/v1/sessions/${mine.id}`, { token: acmeAdmin })).status).toBe(404)
  })

  test("tenant-shared sessions: every member reads and appends, only owner or admin edits", async () => {
    const shared = await create(acmeMember, { title: "Team incident", agent: "claude", visibility: "tenant" })
    expect(await ids(acmeOther)).toContain(shared.id)

    const append = await server.call("POST", `/v1/sessions/${shared.id}/entries`, {
      token: acmeOther,
      body: { agent: "codex", entries: [{ content: "carol checked the logs" }] },
    })
    expect(append.status).toBe(201)
    const entry = (append.body as { entries: Array<{ author: string }> }).entries[0]
    expect(entry?.author).toBe("carol")

    const forbidden = await server.call("PATCH", `/v1/sessions/${shared.id}`, {
      token: acmeOther,
      body: { title: "Renamed by carol" },
    })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body).toMatchObject({ _tag: "Forbidden" })

    const byAdmin = await server.call("PATCH", `/v1/sessions/${shared.id}`, {
      token: acmeAdmin,
      body: { status: "archived" },
    })
    expect(byAdmin.status).toBe(200)

    const pickup = await server.call("POST", `/v1/sessions/${shared.id}/pickup`, {
      token: acmeOther,
      body: { agent: "grok" },
    })
    expect((pickup.body as Pickup).entries.map((e) => e.content)).toEqual(["carol checked the logs"])
  })

  test("owner filter and jq queries respect visibility", async () => {
    const result = await server.call("POST", "/v1/query", {
      token: acmeOther,
      body: { scope: "sessions", filter: ".owner", slurp: false },
    })
    const owners = new Set((result.body as { results: string[] }).results)
    // carol sees her own sessions and tenant-shared ones, never bob's private notes.
    const bobPrivate = await server.call("POST", "/v1/query", {
      token: acmeOther,
      body: { scope: "sessions", filter: 'select(.title == "Bob private notes") | .id' },
    })
    expect((bobPrivate.body as { results: unknown[] }).results).toEqual([])
    expect([...owners].every((owner) => owner === "carol" || owner === "bob" || owner === "alice")).toBe(true)
  })
})

describe("user management", () => {
  test("only tenant admins can list and add users, and only in their own tenant", async () => {
    expect((await server.call("GET", "/v1/users", { token: acmeMember })).status).toBe(403)
    const created = await server.call("POST", "/v1/users", {
      token: acmeAdmin,
      body: { user: "dave", agent: "codex" },
    })
    expect(created.status).toBe(201)
    const issued = created.body as { tenant: string; user: string; role: string; token: string }
    expect(issued).toMatchObject({ tenant: "acme", user: "dave", role: "member" })

    const me = await server.call("GET", "/v1/me", { token: issued.token })
    expect(me.body).toMatchObject({ tenant: "acme", user: "dave", role: "member", agent: "codex" })

    const duplicate = await server.call("POST", "/v1/users", { token: acmeAdmin, body: { user: "dave" } })
    expect(duplicate.status).toBe(409)

    const users = await server.call("GET", "/v1/users", { token: globex })
    expect((users.body as { users: Array<{ user: string }> }).users.map((u) => u.user)).toEqual(["alice"])
  })

  test("revoked tokens stop working immediately; tokens are stored only as hashes", async () => {
    const issued = await server.services.directory.issueToken("acme", "bob", "cursor")
    expect((await server.call("GET", "/v1/me", { token: issued.token })).status).toBe(200)
    await server.services.directory.revokeToken(issued.keyId)
    expect((await server.call("GET", "/v1/me", { token: issued.token })).status).toBe(401)
    const raw = await Bun.file(join(server.dataDir, "system", "principals.ndjson")).text()
    expect(raw).not.toContain(issued.token)
    expect(raw).not.toContain(acmeAdmin)
  })
})
