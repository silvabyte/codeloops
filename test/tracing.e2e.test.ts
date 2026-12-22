/**
 * Observability end to end: a CLI run's trace id reaches the server's log
 * lines, both sides record each onboarding and session step, and neither log
 * contains a password, API key, or invite code.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { createLogger, REDACTED, redact, scrub } from "@codeloops/server"

import { addUser, runCli, signed, startServer, type TestServer, tempDir } from "./helpers.ts"

const PASSWORD = "correct-horse-battery"
const serverLines: string[] = []
let server: TestServer
let home: string
let env: Record<string, string>

const json = (lines: ReadonlyArray<string>) => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
const traceOf = (stderr: string) => /trace=(cli-[0-9a-f]+)/.exec(stderr)?.[1] ?? ""

beforeAll(async () => {
  server = await startServer({
    signup: "open",
    logger: createLogger({ level: "debug", format: "json", write: (line) => serverLines.push(line.trim()) }),
  })
  home = await tempDir("codeloops-trace-")
  env = {
    HOME: home,
    CODELOOPS_CONFIG: join(home, "config.json"),
    CODELOOPS_URL: server.url,
  }
})

afterAll(async () => {
  await server.stop()
  await rm(home, { recursive: true, force: true })
})

describe("server request tracing", () => {
  test("echoes a well-formed x-request-id and replaces a malformed one", async () => {
    const mine = await fetch(`${server.url}/health`, { headers: { "x-request-id": "cli-abc.1" } })
    expect(mine.headers.get("x-request-id")).toBe("cli-abc.1")
    const bad = await fetch(`${server.url}/health`, { headers: { "x-request-id": "no spaces allowed" } })
    expect(bad.headers.get("x-request-id")).toMatch(/^srv-[0-9a-f]{12}$/)
    const none = await fetch(`${server.url}/health`)
    expect(none.headers.get("x-request-id")).toMatch(/^srv-/)
  })

  test("a rejected request logs why and the public key id, never a key", async () => {
    const key = await addUser(server.services, "rejects", "mat")
    const bearer = await fetch(`${server.url}/v1/me`, {
      headers: { authorization: `Bearer ${key}`, "x-request-id": "t-badkey.1" },
    })
    expect(bearer.status).toBe(401)
    const authorization = (await signed(key, "GET", `${server.url}/v1/me`)).replace(
      /Signature=\w+/,
      `Signature=${"0".repeat(128)}`,
    )
    const forged = await fetch(`${server.url}/v1/me`, { headers: { authorization, "x-request-id": "t-badkey.2" } })
    expect(forged.status).toBe(401)
    const lines = json(serverLines).filter((l) => l.event === "http.request")
    expect(lines.find((l) => l.req === "t-badkey.1")).toMatchObject({
      status: 401,
      auth: "rejected",
      reason: expect.stringContaining("malformed or unsupported Authorization header"),
      error: "Unauthorized",
    })
    expect(lines.find((l) => l.req === "t-badkey.2")).toMatchObject({
      status: 401,
      auth: "rejected",
      reason: expect.stringContaining("signature does not match the request"),
      keyId: expect.stringMatching(/^tok_/),
    })
    expect(serverLines.join("\n")).not.toContain(key.slice(3))
  })
})

describe("CLI to server", () => {
  test("connect, save, handoff, and pickup share a trace id across both logs, with no secrets", async () => {
    const connect = await runCli(
      ["connect", "--tenant", "tracing", "--user", "mat", "--agent", "claude", "--password", PASSWORD, "--debug"],
      env,
    )
    expect(connect.code).toBe(0)
    const trace = traceOf(connect.stderr)
    expect(trace).toMatch(/^cli-[0-9a-f]{10}$/)
    expect(connect.stderr).toContain("codeloops[debug] connect.target")
    expect(connect.stderr).toContain("connect.agentKey")

    const handled = json(serverLines).filter((l) => String(l.req).startsWith(`${trace}.`) && l.event === "http.request")
    expect(handled.map((l) => l.path)).toEqual(["/health", "/v1/login", "/v1/signup", "/v1/keys", "/v1/me"])
    expect(handled.find((l) => l.path === "/v1/login")).toMatchObject({ status: 401, error: "Unauthorized" })
    const signup = handled.find((l) => l.path === "/v1/signup")
    expect(signup).toMatchObject({
      op: "auth.signup",
      status: 201,
      tenant: "tracing",
      user: "mat",
      via: "open",
      passwordSet: true,
    })
    expect(String(signup?.ua)).toContain("codeloops-cli/")
    expect(handled.find((l) => l.path === "/v1/me")).toMatchObject({ tenant: "tracing", user: "mat", agent: "claude" })

    const save = await runCli(
      ["save", "--agent", "claude", "--title", "Trace me", "--note", "next: logs", "--to", "codex"],
      env,
    )
    expect(save.code).toBe(0)
    const id = save.stdout.trim()
    const pickup = await runCli(["pickup", id, "--agent", "claude"], env)
    expect(pickup.code).toBe(0)
    const steps = json(serverLines).filter((l) => l.session === id && l.event === "http.request")
    expect(steps.map((l) => l.path)).toEqual([
      "/v1/sessions",
      `/v1/sessions/${id}/handoff`,
      `/v1/sessions/${id}/pickup`,
    ])
    expect(
      json(serverLines).some((l) => l.session === id && l.status === 200 && l.path?.toString().endsWith("/pickup")),
    ).toBe(true)

    const cliLog = await readFile(join(home, ".local", "state", "codeloops", "cli.log"), "utf8")
    expect(cliLog).toContain(trace)
    expect(json(cliLog.trim().split("\n")).some((l) => l.event === "http" && l.req === `${trace}.1`)).toBe(true)
    expect(json(cliLog.trim().split("\n")).find((l) => l.trace === trace && l.event === "command")).toMatchObject({
      exit: 0,
    })

    const config = JSON.parse(await readFile(env.CODELOOPS_CONFIG ?? "", "utf8")) as {
      profiles: Record<string, { token: string; agents: Record<string, string> }>
    }
    const keys = [config.profiles.tracing?.token, ...Object.values(config.profiles.tracing?.agents ?? {})]
    for (const text of [serverLines.join("\n"), cliLog, connect.stderr]) {
      expect(text).not.toContain(PASSWORD)
      for (const key of keys) {
        expect(text).not.toContain(key)
      }
    }
  })

  test("invite codes never reach either log", async () => {
    const admin = await addUser(server.services, "invites", "boss", "admin")
    const invite = await server.call("POST", "/v1/invites", { token: admin, body: { user: "newbie" } })
    const code = (invite.body as { code: string }).code
    const joined = await runCli(
      ["connect", "--tenant", "invites", "--user", "newbie", "--invite", code, "--agent", "codex", "--debug"],
      { ...env, CODELOOPS_CONFIG: join(home, "invite.json") },
    )
    expect(joined.code).toBe(0)
    const cliLog = await readFile(join(home, ".local", "state", "codeloops", "cli.log"), "utf8")
    for (const text of [serverLines.join("\n"), cliLog, joined.stderr]) {
      expect(text).not.toContain(code)
    }
    expect(json(serverLines).find((l) => l.path === "/v1/signup" && l.tenant === "invites")).toMatchObject({
      op: "auth.signup",
      via: "invite",
      status: 201,
    })
  })

  test("a failed command prints its trace id, and doctor checks the whole path", async () => {
    const revoked = await server.services.directory.issueToken("tracing", "mat", "gone")
    await server.services.directory.revokeToken(revoked.keyId)
    const bad = await runCli(["find"], { ...env, CODELOOPS_TOKEN: revoked.token })
    expect(bad.code).toBe(1)
    const trace = /trace (cli-[0-9a-f]+)/.exec(bad.stderr)?.[1]
    expect(trace).toBeDefined()
    expect(json(serverLines).some((l) => String(l.req).startsWith(`${trace}.`) && l.status === 401)).toBe(true)

    const doctor = await runCli(["doctor", "--json"], env)
    expect(doctor.code).toBe(0)
    const report = JSON.parse(doctor.stdout) as { checks: Record<string, { ok: boolean }>; key: string }
    expect(report.checks.server?.ok).toBe(true)
    expect(report.checks.auth?.ok).toBe(true)
    expect(report.key).toContain("fingerprint")
  })
})

describe("redaction", () => {
  test("drops secret-named fields and token-shaped text", () => {
    expect(redact({ password: "x", token: "y", authorization: "z", user: "mat" })).toEqual({
      password: REDACTED,
      token: REDACTED,
      authorization: REDACTED,
      user: "mat",
    })
    expect(scrub("bad key cl_abcdefghijklmnop and invite clinv_abcdefghijkl")).toBe(
      `bad key cl_${REDACTED} and invite clinv_${REDACTED}`,
    )
  })
})
