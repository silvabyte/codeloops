import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Entry, Pickup, Session } from "@codeloops/api"

import { addUser, startServer, type TestServer } from "../../../test/helpers.ts"

let server: TestServer
let token: string

beforeAll(async () => {
  server = await startServer()
  token = await addUser(server.services, "acme", "mat", "admin")
})

afterAll(() => server.stop())

const create = async (body: Record<string, unknown>): Promise<Session> => {
  const response = await server.call("POST", "/v1/sessions", { token, body })
  expect(response.status).toBe(201)
  return response.body as Session
}

describe("REST API", () => {
  test("health is public and reports the version", async () => {
    const response = await server.call("GET", "/health")
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true, version: "0.6.0", signup: "invite" })
  })

  test("the root is an index that points at the docs, not a 404", async () => {
    const response = await server.call("GET", "/")
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      name: "CodeLoops",
      version: "0.6.0",
      links: { docs: "/docs", docsMarkdown: "/docs.md", openapi: "/openapi.json" },
    })
  })

  test("docs.md is the whole API as markdown and /docs stays small", async () => {
    const md = await fetch(`${server.url}/docs.md`)
    expect(md.status).toBe(200)
    expect(md.headers.get("content-type")).toContain("text/markdown")
    const text = await md.text()
    expect(text).toContain("# CodeLoops API")
    expect(text).toContain("### POST /v1/sessions/{id}/handoff: Hand off")
    expect(text).toContain("### Session")
    expect(text).toContain("## auth\n\nEvery endpoint outside system and auth requires a signed request.")
    expect(text).toContain('-H "Authorization: $(codeloops sign GET /v1/me)"')
    const docs = await fetch(`${server.url}/docs`)
    expect(docs.status).toBe(200)
    expect((await docs.text()).length).toBeLessThan(200_000)
  })

  test("/docs shows only the signed curl samples, not Scalar's Basic auth snippets or request runner", async () => {
    const html = await (await fetch(`${server.url}/docs`)).text()
    expect(html).toContain('"hiddenClients":true')
    expect(html).toContain('"hideTestRequestButton":true')
    expect(html).toContain('"preferredSecurityScheme":"signed"')
    expect(html).toContain('"x-codeSamples"')
    expect(html).toContain("codeloops sign GET /v1/me")
  })

  test("every /v1 route except signup and login requires a valid API key", async () => {
    for (const path of ["/v1/me", "/v1/sessions", "/v1/users", "/v1/keys"]) {
      expect((await server.call("GET", path)).status).toBe(401)
      const bearer = await fetch(`${server.url}${path}`, { headers: { authorization: `Bearer ${token}` } })
      expect(bearer.status).toBe(401)
      expect(await bearer.json()).toMatchObject({ _tag: "Unauthorized" })
    }
  })

  test("me returns the principal behind the token", async () => {
    const response = await server.call("GET", "/v1/me", { token })
    expect(response.body).toEqual({ tenant: "acme", user: "mat", role: "admin", keyId: expect.stringMatching(/^tok_/) })
  })

  test("create, read, update, append, and page through entries", async () => {
    const session = await create({
      title: "API flow",
      agent: "claude",
      project: "api",
      tags: ["rest"],
      entries: [{ role: "user", content: "hello" }],
    })
    expect(session).toMatchObject({
      tenant: "acme",
      owner: "mat",
      title: "API flow",
      visibility: "private",
      status: "open",
      agent: "claude",
      agents: ["claude"],
      entryCount: 1,
    })
    expect(session.id).toMatch(/^ses_[0-9a-z]{24}$/)

    const fetched = await server.call("GET", `/v1/sessions/${session.id}`, { token })
    expect(fetched.body).toEqual(session)

    const patched = await server.call("PATCH", `/v1/sessions/${session.id}`, {
      token,
      body: { summary: "A summary", tags: ["rest", "api"] },
    })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ summary: "A summary", tags: ["rest", "api"], title: "API flow" })

    const entries = Array.from({ length: 5 }, (_, index) => ({ role: "assistant", content: `reply ${index}` }))
    const appended = await server.call("POST", `/v1/sessions/${session.id}/entries`, {
      token,
      body: { agent: "codex", entries },
    })
    expect(appended.status).toBe(201)
    const { entries: written, session: after } = appended.body as { entries: Entry[]; session: Session }
    expect(written.map((entry) => entry.seq)).toEqual([2, 3, 4, 5, 6])
    expect(after.agents).toEqual(["claude", "codex"])

    const page1 = await server.call("GET", `/v1/sessions/${session.id}/entries?limit=4`, { token })
    const body1 = page1.body as { entries: Entry[]; next?: number }
    expect(body1.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4])
    expect(body1.next).toBe(4)
    const page2 = await server.call("GET", `/v1/sessions/${session.id}/entries?after=4&limit=4`, { token })
    const body2 = page2.body as { entries: Entry[]; next?: number }
    expect(body2.entries.map((entry) => entry.seq)).toEqual([5, 6])
    expect(body2.next).toBeUndefined()
  })

  test("the raw log is served as NDJSON", async () => {
    const session = await create({
      title: "Export",
      agent: "cursor",
      entries: [{ content: "a" }, { content: "b" }],
    })
    const response = await server.call("GET", `/v1/sessions/${session.id}/ndjson`, { token })
    expect(response.status).toBe(200)
    expect(response.type).toContain("application/x-ndjson")
    const lines = response.text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Entry)
    expect(lines.map((entry) => entry.content)).toEqual(["a", "b"])
  })

  test("list filters by text, project, agent, tag, and status, newest first", async () => {
    const a = await create({ title: "Payments retry logic", agent: "claude", project: "billing", tags: ["p1"] })
    const b = await create({ title: "Unrelated", agent: "cursor", project: "web" })
    await server.call("POST", `/v1/sessions/${b.id}/entries`, {
      token,
      body: { agent: "cursor", entries: [{ content: "we discussed the payments webhook" }] },
    })
    const list = async (query: string) =>
      ((await server.call("GET", `/v1/sessions?${query}`, { token })).body as { sessions: Session[] }).sessions.map(
        (session) => session.id,
      )

    // Metadata hits outrank transcript hits.
    expect((await list("q=payments")).slice(0, 2)).toEqual([a.id, b.id])
    expect(await list("q=payments%20webhook")).toEqual([b.id])
    expect(await list("project=billing")).toEqual([a.id])
    expect(await list("agent=cursor")).toContain(b.id)
    expect(await list("agent=cursor")).not.toContain(a.id)
    expect(await list("tag=p1")).toEqual([a.id])
    expect((await list("limit=1")).length).toBe(1)

    await server.call("PATCH", `/v1/sessions/${a.id}`, { token, body: { status: "archived" } })
    expect(await list("project=billing")).toEqual([])
    expect(await list("project=billing&status=archived")).toEqual([a.id])
  })

  test("handoff and pickup return the full context and record the pickup", async () => {
    const session = await create({
      title: "Search ranking",
      agent: "claude",
      project: "xyz",
      entries: [
        { role: "user", content: "Make search rank by recency" },
        { role: "assistant", content: "Added a recency boost" },
      ],
    })
    const handoff = await server.call("POST", `/v1/sessions/${session.id}/handoff`, {
      token,
      body: { agent: "claude", to: "codex", note: "Tests pass. Next: tune the boost weight." },
    })
    expect(handoff.status).toBe(201)
    expect((handoff.body as Session).handoff).toMatchObject({ from: "claude", to: "codex", seq: 3 })

    const pickup = await server.call("POST", `/v1/sessions/${session.id}/pickup`, { token, body: { agent: "codex" } })
    expect(pickup.status).toBe(200)
    const body = pickup.body as Pickup
    expect(body.entries.map((entry) => entry.content)).toEqual([
      "Make search rank by recency",
      "Added a recency boost",
      "Tests pass. Next: tune the boost weight.",
    ])
    expect(body.handoff?.note).toBe("Tests pass. Next: tune the boost weight.")
    expect(body.truncated).toBe(false)
    expect(body.context).toContain("# CodeLoops session: Search ranking")
    expect(body.context).toContain("## Handoff note from claude to codex")
    expect(body.context).toContain("Added a recency boost")
    expect(body.session.agents).toEqual(["claude", "codex"])
    expect(body.session.entryCount).toBe(4)

    const limited = await server.call("POST", `/v1/sessions/${session.id}/pickup`, {
      token,
      body: { agent: "grok", maxEntries: 2 },
    })
    const limitedBody = limited.body as Pickup
    expect(limitedBody.truncated).toBe(true)
    expect(limitedBody.entries.map((entry) => entry.seq)).toEqual([3, 4])
  })

  test("find-and-pickup resolves a session from a description", async () => {
    const target = await create({ title: "Kafka consumer lag", agent: "cursor", project: "ingest" })
    await create({ title: "Kafka docs", agent: "claude", project: "ingest" })
    const response = await server.call("POST", "/v1/pickup", {
      token,
      body: { agent: "codex", query: "kafka", from: "cursor" },
    })
    expect(response.status).toBe(200)
    expect((response.body as Pickup).session.id).toBe(target.id)

    const missing = await server.call("POST", "/v1/pickup", { token, body: { agent: "codex", query: "zzz-nothing" } })
    expect(missing.status).toBe(404)
    expect(missing.body).toMatchObject({ _tag: "NotFound" })
  })

  test("invalid input is rejected with 400", async () => {
    const cases: Array<[string, string, unknown]> = [
      ["POST", "/v1/sessions", { title: "", agent: "claude" }],
      ["POST", "/v1/sessions", { title: "x", agent: "Not A Slug" }],
      ["POST", "/v1/sessions", { title: "x", agent: "claude", visibility: "public" }],
      ["POST", "/v1/query", { filter: ".", scope: "everything" }],
    ]
    for (const [method, path, body] of cases) {
      expect((await server.call(method, path, { token, body })).status).toBe(400)
    }
    const session = await create({ title: "Valid", agent: "claude" })
    const empty = await server.call("POST", `/v1/sessions/${session.id}/entries`, {
      token,
      body: { agent: "claude", entries: [] },
    })
    expect(empty.status).toBe(400)
    expect((await server.call("GET", "/v1/sessions/../../etc/passwd", { token })).status).toBe(404)
    expect((await server.call("GET", "/v1/sessions/ses_zzzzzzzzzzzzzzzzzzzzzzzz", { token })).status).toBe(404)
  })

  test("there is no hard delete: DELETE and PUT are not routes", async () => {
    const session = await create({ title: "Keep me", agent: "claude", entries: [{ content: "x" }] })
    for (const method of ["DELETE", "PUT"]) {
      const response = await server.call(method, `/v1/sessions/${session.id}`, { token })
      expect([404, 405]).toContain(response.status)
    }
    expect((await server.call("DELETE", `/v1/sessions/${session.id}/entries`, { token })).status).not.toBeLessThan(400)
    const still = await server.call("GET", `/v1/sessions/${session.id}`, { token })
    expect((still.body as Session).entryCount).toBe(1)
  })

  test("serves its own OpenAPI document and docs", async () => {
    const spec = await server.call("GET", "/openapi.json")
    expect(spec.status).toBe(200)
    expect(spec.body).toMatchObject({ openapi: "3.1.0", info: { title: "CodeLoops" } })
    expect((await server.call("GET", "/docs")).status).toBe(200)
  })
})
