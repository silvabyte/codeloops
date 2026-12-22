import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { CodeLoopsError, createCodeLoopsClient, sdk } from "@codeloops/client"

import { addUser, startServer, type TestServer } from "../../../test/helpers.ts"

let server: TestServer
let token: string

beforeAll(async () => {
  server = await startServer()
  token = await addUser(server.services, "acme", "mat", "admin")
})

afterAll(() => server.stop())

describe("generated client bindings against a live server", () => {
  test("covers every operation end to end", async () => {
    const api = createCodeLoopsClient({ baseUrl: server.url, token })

    expect(await api.health()).toEqual({ ok: true, version: "0.2.0" })
    expect(await api.me()).toEqual({ tenant: "acme", user: "mat", role: "admin" })

    const session = await api.create({
      title: "Client test",
      agent: "claude",
      project: "sdk",
      tags: ["gen"],
      entries: [{ role: "user", content: "hello from the generated client" }],
    })
    expect(session.entryCount).toBe(1)

    expect((await api.get(session.id)).title).toBe("Client test")
    expect((await api.update(session.id, { summary: "via sdk" })).summary).toBe("via sdk")

    const appended = await api.append(session.id, {
      agent: "codex",
      entries: [{ role: "assistant", content: "reply", data: { raw: [1, 2, 3] } }],
    })
    expect(appended.entries[0]?.seq).toBe(2)
    expect(appended.entries[0]?.data).toEqual({ raw: [1, 2, 3] })

    const page = await api.entries(session.id, { after: 1, limit: 10 })
    expect(page.entries.map((entry) => entry.content)).toEqual(["reply"])

    const ndjson = await api.ndjson(session.id)
    expect(ndjson.trimEnd().split("\n")).toHaveLength(2)

    const listed = await api.list({ q: "generated client", limit: 5 })
    expect(listed.sessions.map((s) => s.id)).toEqual([session.id])

    const handed = await api.handoff(session.id, { agent: "codex", to: "grok", note: "your turn" })
    expect(handed.handoff?.to).toBe("grok")

    const pickup = await api.pickup(session.id, { agent: "grok" })
    expect(pickup.handoff?.note).toBe("your turn")
    expect(pickup.context).toContain("hello from the generated client")

    const found = await api.findAndPickup({ agent: "cursor", project: "sdk" })
    expect(found.session.id).toBe(session.id)

    const queried = await api.query({ scope: "entries", filter: ".agent", sessions: [session.id], slurp: false })
    expect(queried.results).toEqual(["claude", "codex", "codex", "grok", "cursor"])

    const user = await api.createUser({ user: "eve", role: "member" })
    expect(user.token).toStartWith("cl_")
    expect((await api.listUsers()).users.map((u) => u.user)).toEqual(["eve", "mat"])
  })

  test("errors surface as CodeLoopsError with the API error tag and status", async () => {
    const anonymous = createCodeLoopsClient({ baseUrl: server.url })
    const unauthorized = await anonymous.me().catch((error: unknown) => error)
    expect(unauthorized).toBeInstanceOf(CodeLoopsError)
    expect(unauthorized).toMatchObject({ status: 401, tag: "Unauthorized" })

    const api = createCodeLoopsClient({ baseUrl: server.url, token })
    const missing = await api.get("ses_000000000000000000000000").catch((error: unknown) => error)
    expect(missing).toMatchObject({ status: 404, tag: "NotFound" })
  })

  test("the raw generated SDK functions are usable directly", async () => {
    const { client } = createCodeLoopsClient({ baseUrl: server.url, token })
    const { data, response } = await sdk.sessionsMe({ client })
    expect(response?.status).toBe(200)
    expect(data?.user).toBe("mat")
  })
})
