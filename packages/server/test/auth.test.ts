import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { ApiKey, Invite, Principal, Session } from "@codeloops/api"

import { addUser, startServer, type TestServer } from "../../../test/helpers.ts"

interface Issued {
  tenant: string
  user: string
  role: string
  keyId: string
  agent?: string
  token: string
}

let open: TestServer
let closed: TestServer

beforeAll(async () => {
  open = await startServer({ signup: "open" })
  closed = await startServer()
})

afterAll(async () => {
  await open.stop()
  await closed.stop()
})

const post = (server: TestServer, path: string, body: unknown, token?: string) =>
  server.call("POST", path, { body, ...(token === undefined ? {} : { token }) })

const signup = async (server: TestServer, body: Record<string, unknown>): Promise<Issued> => {
  const response = await post(server, "/v1/signup", body)
  expect(response.status).toBe(201)
  return response.body as Issued
}

const me = async (server: TestServer, token: string) =>
  (await server.call("GET", "/v1/me", { token })).body as Principal

const invite = async (server: TestServer, token: string, body: Record<string, unknown> = {}): Promise<Invite> => {
  const response = await post(server, "/v1/invites", body, token)
  expect(response.status).toBe(201)
  return response.body as Invite
}

describe("signup", () => {
  test("health reports the signup mode", async () => {
    expect(((await open.call("GET", "/health")).body as { signup: string }).signup).toBe("open")
    expect(((await closed.call("GET", "/health")).body as { signup: string }).signup).toBe("invite")
  })

  test("open server: a new tenant is created and its first user is admin", async () => {
    const issued = await signup(open, { tenant: "silvabyte", user: "mat", password: "correct horse" })
    expect(issued).toMatchObject({ tenant: "silvabyte", user: "mat", role: "admin" })
    expect(issued.token).toStartWith("cl_")
    expect(issued.keyId).toMatch(/^tok_/)
    expect(await me(open, issued.token)).toEqual({
      tenant: "silvabyte",
      user: "mat",
      role: "admin",
      keyId: issued.keyId,
    })
  })

  test("nobody joins an existing tenant without an invite, even on an open server", async () => {
    await signup(open, { tenant: "dovenmuehle", user: "mat", password: "correct horse" })
    const squat = await post(open, "/v1/signup", { tenant: "dovenmuehle", user: "mallory" })
    expect(squat.status).toBe(409)
    expect(squat.body).toMatchObject({ _tag: "Conflict" })
  })

  test("creating a tenant needs a password, and example names are reserved", async () => {
    const bare = await post(open, "/v1/signup", { tenant: "no-password-co", user: "mat" })
    expect(bare.status).toBe(403)
    expect((bare.body as { message: string }).message).toContain("needs a password")
    for (const tenant of ["acme", "demo", "test"]) {
      const taken = await post(open, "/v1/signup", { tenant, user: "mat", password: "correct horse" })
      expect(taken.status).toBe(403)
      expect((taken.body as { message: string }).message).toContain("reserved for examples")
    }
  })

  test("invite-only server: no invite, no account", async () => {
    const response = await post(closed, "/v1/signup", { tenant: "newco", user: "mat" })
    expect(response.status).toBe(403)
    expect(response.body).toMatchObject({ _tag: "Forbidden" })
    expect(await closed.services.directory.hasTenant("newco")).toBe(false)
  })

  test("invites: admin only, single use, bound to their tenant and optional user", async () => {
    const admin = await addUser(closed.services, "acme", "alice", "admin")
    const member = await addUser(closed.services, "acme", "bob")
    await addUser(closed.services, "globex", "gina", "admin")
    expect((await post(closed, "/v1/invites", {}, member)).status).toBe(403)

    const code = await invite(closed, admin, { user: "carol" })
    expect(code).toMatchObject({ tenant: "acme", role: "member", user: "carol" })
    // Wrong tenant and wrong user are rejected without consuming the invite.
    expect((await post(closed, "/v1/signup", { tenant: "globex", user: "carol", invite: code.code })).status).toBe(403)
    expect((await post(closed, "/v1/signup", { tenant: "acme", user: "eve", invite: code.code })).status).toBe(403)
    const carol = await signup(closed, { tenant: "acme", user: "carol", invite: code.code, agent: "cursor" })
    expect(carol).toMatchObject({ tenant: "acme", user: "carol", role: "member", agent: "cursor" })
    expect((await post(closed, "/v1/signup", { tenant: "acme", user: "carol2", invite: code.code })).status).toBe(403)

    const forAdmin = await invite(closed, admin, { role: "admin" })
    expect((await post(closed, "/v1/signup", { tenant: "acme", user: "bob", invite: forAdmin.code })).status).toBe(409)
    expect(await signup(closed, { tenant: "acme", user: "dana", invite: forAdmin.code })).toMatchObject({
      role: "admin",
    })
    expect((await post(closed, "/v1/signup", { tenant: "acme", user: "x", invite: "clinv_bogus" })).status).toBe(403)
  })
})

describe("login", () => {
  test("a password buys a new API key, labeled with the agent", async () => {
    const response = await post(open, "/v1/login", {
      tenant: "silvabyte",
      user: "mat",
      password: "correct horse",
      agent: "codex",
    })
    expect(response.status).toBe(200)
    const issued = response.body as Issued
    expect(await me(open, issued.token)).toMatchObject({ tenant: "silvabyte", user: "mat", agent: "codex" })
  })

  test("wrong password, unknown user, unknown tenant, and no password all fail alike", async () => {
    for (const body of [
      { tenant: "silvabyte", user: "mat", password: "wrong password" },
      { tenant: "silvabyte", user: "nobody", password: "correct horse" },
      { tenant: "nowhere", user: "mat", password: "correct horse" },
      // dovenmuehle/mat signed up without a password: keys only.
      { tenant: "dovenmuehle", user: "mat", password: "anything at all" },
    ]) {
      const response = await post(open, "/v1/login", body)
      expect(response.status).toBe(401)
      expect(response.body).toEqual({ _tag: "Unauthorized", message: "invalid tenant, user, or password" })
    }
  })

  test("a user can change their password with their key, then log in", async () => {
    const key = (await signup(open, { tenant: "pwco", user: "pat", password: "first password" })).token
    expect((await post(open, "/v1/me/password", { password: "short" }, key)).status).toBe(400)
    expect((await post(open, "/v1/me/password", { password: "long enough now" }, key)).status).toBe(204)
    const login = await post(open, "/v1/login", { tenant: "pwco", user: "pat", password: "long enough now" })
    expect(login.status).toBe(200)
  })

  test("repeated failures are rate limited per user", async () => {
    await signup(open, { tenant: "brute", user: "target", password: "the real one" })
    const attempt = (password: string) => post(open, "/v1/login", { tenant: "brute", user: "target", password })
    for (let i = 0; i < 10; i++) {
      expect((await attempt(`guess ${i}`)).status).toBe(401)
    }
    const limited = await attempt("the real one")
    expect(limited.status).toBe(429)
    expect(limited.body).toMatchObject({ _tag: "RateLimited" })
  })

  test("passwords, keys, and invite codes never reach disk in the clear", async () => {
    const raw = await Bun.file(join(open.dataDir, "system", "principals.ndjson")).text()
    expect(raw).not.toContain("correct horse")
    expect(raw).not.toContain("long enough now")
    expect(raw).toContain('"op":"user.password"')
    expect(raw).toMatch(/\$argon2id\$/)
  })
})

describe("API keys", () => {
  test("one key per agent; members manage their own keys, admins the tenant's", async () => {
    const admin = await addUser(open.services, "keyco", "ann", "admin")
    const member = await addUser(open.services, "keyco", "ben")
    const outsider = await addUser(open.services, "otherco", "ann", "admin")

    const created = await post(open, "/v1/keys", { agent: "claude" }, member)
    expect(created.status).toBe(201)
    const claude = created.body as Issued
    expect(await me(open, claude.token)).toMatchObject({ tenant: "keyco", user: "ben", agent: "claude" })

    const mine = ((await open.call("GET", "/v1/keys", { token: member })).body as { keys: ApiKey[] }).keys
    expect(mine.map((k) => k.user)).toEqual(["ben", "ben"])
    expect(mine.map((k) => k.agent)).toContain("claude")
    expect(JSON.stringify(mine)).not.toContain(claude.token)
    const all = ((await open.call("GET", "/v1/keys", { token: admin })).body as { keys: ApiKey[] }).keys
    expect(new Set(all.map((k) => k.user))).toEqual(new Set(["ann", "ben"]))
    const other = ((await open.call("GET", "/v1/keys", { token: outsider })).body as { keys: ApiKey[] }).keys
    expect(other.every((k) => k.tenant === "otherco")).toBe(true)

    const adminKey = all.find((k) => k.user === "ann")
    // A member cannot revoke someone else's key; another tenant cannot even see it.
    expect((await post(open, `/v1/keys/${adminKey?.id}/revoke`, {}, member)).status).toBe(404)
    expect((await post(open, `/v1/keys/${claude.keyId}/revoke`, {}, outsider)).status).toBe(404)
    expect((await me(open, claude.token)).user).toBe("ben")

    const revoked = await post(open, `/v1/keys/${claude.keyId}/revoke`, {}, admin)
    expect(revoked.status).toBe(200)
    expect(revoked.body).toMatchObject({ id: claude.keyId, user: "ben", revokedAt: expect.any(String) })
    expect((await open.call("GET", "/v1/me", { token: claude.token })).status).toBe(401)
    expect((await post(open, `/v1/keys/${claude.keyId}/revoke`, {}, admin)).status).toBe(404)
    // The member's own key is untouched.
    expect((await me(open, member)).user).toBe("ben")
  })
})

describe("self-service accounts keep tenants isolated", () => {
  test("the same user name in two signed-up tenants is two principals with separate data", async () => {
    const personal = (await post(open, "/v1/login", { tenant: "silvabyte", user: "mat", password: "correct horse" }))
      .body as Issued
    const work = (
      await post(
        open,
        "/v1/keys",
        {},
        (
          await signup(open, { tenant: "work-co", user: "mat", password: "correct horse" })
        ).token,
      )
    ).body as Issued

    const create = async (token: string, title: string) =>
      (await post(open, "/v1/sessions", { title, agent: "claude", visibility: "tenant" }, token)).body as Session
    const side = await create(personal.token, "Side project")
    const job = await create(work.token, "Company project")

    const titles = async (token: string) =>
      ((await open.call("GET", "/v1/sessions", { token })).body as { sessions: Session[] }).sessions.map((s) => s.title)
    expect(await titles(personal.token)).toEqual(["Side project"])
    expect(await titles(work.token)).toEqual(["Company project"])
    expect((await open.call("GET", `/v1/sessions/${job.id}`, { token: personal.token })).status).toBe(404)
    expect((await open.call("GET", `/v1/sessions/${side.id}`, { token: work.token })).status).toBe(404)
    // An admin's invite only ever admits users to the admin's own tenant.
    const code = await invite(open, work.token)
    expect(code.tenant).toBe("work-co")
    expect((await post(open, "/v1/signup", { tenant: "silvabyte", user: "spy", invite: code.code })).status).toBe(403)
  })

  test("principals.ndjson only grows", async () => {
    const path = join(open.dataDir, "system", "principals.ndjson")
    const before = await Bun.file(path).text()
    await signup(open, { tenant: "growth", user: "g", password: "correct horse" })
    const after = await Bun.file(path).text()
    expect(after.startsWith(before)).toBe(true)
    expect(after.length).toBeGreaterThan(before.length)
  })
})
