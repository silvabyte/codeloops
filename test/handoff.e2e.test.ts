/**
 * The primary use case, end to end, across real process boundaries:
 *
 *   1. Claude Code saves its session (transcript + handoff note) with the CLI.
 *   2. Grok, the daily driver, finds that session over plain REST and adds
 *      "pick this up in Codex".
 *   3. Codex runs `codeloops pickup "xyz" --from claude` and gets the full
 *      history and handoff note, continues, and hands back.
 *   4. Claude picks it back up through the generated client and sees Codex's work.
 *
 * The server runs as a separate `codeloops serve` process over an isolated
 * data directory, bootstrapped by `codeloops init`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createCodeLoopsClient, type Pickup, type Session } from "@codeloops/client"

import { CLI, runCli, signed, tempDir } from "./helpers.ts"

let home: string
let url: string
let token: string
let serverProc: ReturnType<typeof Bun.spawn>
let env: Record<string, string>

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const { port } = probe
  probe.stop(true)
  return port ?? 0
}

const waitForHealth = async (base: string): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(`${base}/health`)).ok) {
        return
      }
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(50)
  }
  throw new Error("codeloops serve did not become healthy")
}

beforeAll(async () => {
  home = await tempDir("codeloops-e2e-")
  const port = freePort()
  url = `http://127.0.0.1:${port}`
  env = {
    HOME: home,
    CODELOOPS_CONFIG: join(home, "config.json"),
    CODELOOPS_DATA: join(home, "data"),
    USER: "mat",
  }
  const init = await runCli(["init", "--port", String(port), "--json"], env)
  expect(init.code).toBe(0)
  token = (JSON.parse(init.stdout) as { token: string }).token
  serverProc = Bun.spawn([process.execPath, CLI, "serve", "--port", String(port)], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdout: "ignore",
    stderr: "ignore",
  })
  await waitForHealth(url)
})

afterAll(async () => {
  serverProc.kill()
  await serverProc.exited
  await rm(home, { recursive: true, force: true })
})

const rest = async (method: string, path: string, body?: unknown, apiKey = token) => {
  const text = body === undefined ? undefined : JSON.stringify(body)
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { authorization: await signed(apiKey, method, `${url}${path}`, text), "content-type": "application/json" },
    ...(text === undefined ? {} : { body: text }),
  })
  return { status: response.status, body: (await response.json()) as unknown }
}

describe("cross-agent handoff", () => {
  let sessionId: string

  test("1. Claude saves its session with the full transcript and a handoff note", async () => {
    const transcript = join(home, "claude-session.jsonl")
    const lines = [
      { type: "user", uuid: "u1", message: { role: "user", content: "XYZ: migrate auth from sessions to JWT" } },
      {
        type: "assistant",
        uuid: "a1",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "Plan: 1) add JWT issuer 2) dual-read middleware 3) remove cookies" }],
        },
      },
      { type: "user", uuid: "u2", message: { role: "user", content: "Do steps 1 and 2" } },
      {
        type: "assistant",
        uuid: "a2",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done: issuer in auth/jwt.ts, middleware in auth/dual.ts" }],
        },
      },
    ]
    await writeFile(transcript, lines.map((line) => JSON.stringify(line)).join("\n"))
    const saved = await runCli(
      [
        "save",
        "--agent",
        "claude",
        "--title",
        "XYZ auth: sessions to JWT",
        "--project",
        "xyz",
        "--tag",
        "auth",
        "--file",
        transcript,
        "--note",
        "Steps 1-2 done and tested. Step 3 (remove cookies) is next; keep dual-read until clients upgrade.",
      ],
      env,
    )
    expect(saved.code).toBe(0)
    sessionId = saved.stdout.trim()
    expect(sessionId).toMatch(/^ses_/)
  })

  test("2. Grok finds it over REST and asks for a pickup in Codex", async () => {
    const found = await rest("GET", "/v1/sessions?q=xyz%20auth&agent=claude")
    expect(found.status).toBe(200)
    const [first] = (found.body as { sessions: Session[] }).sessions
    expect(first?.id).toBe(sessionId)
    expect(first?.handoff?.from).toBe("claude")

    const note = await rest("POST", `/v1/sessions/${sessionId}/handoff`, {
      agent: "grok",
      to: "codex",
      note: "Mat says: pick this up in Codex and finish step 3 today.",
    })
    expect(note.status).toBe(201)
    expect((note.body as Session).handoff).toMatchObject({ from: "grok", to: "codex" })
  })

  test("3. Codex picks it up by description and gets the whole history", async () => {
    const markdown = await runCli(["pickup", "xyz", "auth", "--from", "claude", "--agent", "codex"], env)
    expect(markdown.code).toBe(0)
    const context = markdown.stdout
    expect(context).toContain(`# CodeLoops session: XYZ auth: sessions to JWT`)
    expect(context).toContain(`- Session: ${sessionId}`)
    expect(context).toContain("## Handoff note from grok to codex")
    expect(context).toContain("finish step 3 today")
    // Every turn of Claude's transcript, then both handoff notes, in order.
    const transcript = context.slice(context.indexOf("## Transcript"))
    const order = [
      "XYZ: migrate auth from sessions to JWT",
      "Plan: 1) add JWT issuer 2) dual-read middleware 3) remove cookies",
      "Do steps 1 and 2",
      "Done: issuer in auth/jwt.ts, middleware in auth/dual.ts",
      "Step 3 (remove cookies) is next",
      "finish step 3 today",
    ].map((text) => transcript.indexOf(text))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)

    const json = JSON.parse((await runCli(["pickup", sessionId, "--agent", "codex", "--json"], env)).stdout) as Pickup
    expect(json.truncated).toBe(false)
    expect(json.entries.filter((e) => e.kind === "message").map((e) => e.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ])
    expect(json.entries.find((e) => e.role === "assistant")?.data).toMatchObject({ uuid: "a1" })

    expect(
      (
        await runCli(
          [
            "append",
            sessionId,
            "--agent",
            "codex",
            "--role",
            "assistant",
            "Step 3 done: cookies removed, dual-read kept behind a flag",
          ],
          env,
        )
      ).code,
    ).toBe(0)
    expect(
      (
        await runCli(
          [
            "handoff",
            sessionId,
            "--agent",
            "codex",
            "--to",
            "claude",
            "--note",
            "All 3 steps done. Review auth/dual.ts flag before release.",
          ],
          env,
        )
      ).code,
    ).toBe(0)
  })

  test("4. Claude picks it back up with the generated client and sees Codex's work", async () => {
    const api = createCodeLoopsClient({ baseUrl: url, token })
    const pickup = await api.findAndPickup({ agent: "claude", project: "xyz" })
    expect(pickup.session.id).toBe(sessionId)
    expect(pickup.handoff).toMatchObject({ from: "codex", to: "claude" })
    expect(pickup.context).toContain("Step 3 done: cookies removed")
    expect(pickup.session.agents).toEqual(["claude", "grok", "codex"])
    const kinds = pickup.entries.map((e) => `${e.agent}:${e.kind}`)
    expect(kinds).toEqual([
      "claude:message",
      "claude:message",
      "claude:message",
      "claude:message",
      "claude:handoff",
      "grok:handoff",
      "codex:pickup",
      "codex:pickup",
      "codex:message",
      "codex:handoff",
    ])
  })

  test("5. The whole history is a plain NDJSON file that jq reads directly", async () => {
    const path = join(home, "data", "tenants", "personal", "sessions", `${sessionId}.ndjson`)
    const raw = await readFile(path, "utf8")
    expect(raw.trimEnd().split("\n")).toHaveLength(11)
    const proc = Bun.spawn(["jq", "-r", 'select(.kind == "handoff") | "\\(.agent)->\\(.to)"', path], { stdout: "pipe" })
    expect((await new Response(proc.stdout).text()).trim().split("\n")).toEqual([
      "claude->null",
      "grok->codex",
      "codex->claude",
    ])
    const viaApi = await rest("POST", "/v1/query", {
      scope: "entries",
      sessions: [sessionId],
      filter: 'select(.kind == "handoff") | .agent',
    })
    expect(viaApi.body).toEqual({ results: ["claude", "grok", "codex"] })
  })

  test("6. Other users and tenants cannot find or pick it up", async () => {
    const data = ["--data", join(home, "data")]
    const teammate = JSON.parse((await runCli(["admin", "user", "add", "personal", "guest", ...data], env)).stdout)
    await runCli(["admin", "tenant", "add", "other", ...data], env)
    const outsider = JSON.parse(
      (await runCli(["admin", "user", "add", "other", "mat", "--admin", ...data], env)).stdout,
    )
    for (const apiKey of [teammate.token as string, outsider.token as string]) {
      expect(
        ((await rest("GET", "/v1/sessions?q=xyz", undefined, apiKey)).body as { sessions: Session[] }).sessions,
      ).toEqual([])
      expect((await rest("POST", "/v1/pickup", { agent: "codex", query: "xyz" }, apiKey)).status).toBe(404)
      expect((await rest("GET", `/v1/sessions/${sessionId}`, undefined, apiKey)).status).toBe(404)
    }
  })

  test("7. Another agent connects itself with no secret and picks up the same session", async () => {
    const connect = await runCli(
      ["connect", "--tenant", "personal", "--user", "mat", "--agent", "cursor", "--json"],
      env,
    )
    expect(connect.code).toBe(0)
    expect(JSON.parse(connect.stdout)).toMatchObject({
      tenant: "personal",
      user: "mat",
      agent: "cursor",
      via: "saved login",
    })
    const picked = await runCli(["pickup", sessionId, "--json"], { ...env, CODELOOPS_AGENT: "cursor" })
    expect((JSON.parse(picked.stdout) as Pickup).session.id).toBe(sessionId)
  })
})
