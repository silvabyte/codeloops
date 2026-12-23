import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Pickup, Session } from "@codeloops/client"
import { SKILL_PATH } from "../../../scripts/gen-skill.ts"
import { addUser, runCli, startServer, type TestServer, tempDir } from "../../../test/helpers.ts"
import { DISPATCHED } from "../src/commands.ts"
import { agentPrompt, skill } from "../src/guide.ts"
import { COMMAND_NAMES, commandHelp } from "../src/help.ts"

let server: TestServer
let home: string
let env: Record<string, string>

beforeAll(async () => {
  server = await startServer()
  home = await tempDir("codeloops-cli-")
  const token = await addUser(server.services, "acme", "mat", "admin")
  env = {
    HOME: home,
    CODELOOPS_CONFIG: join(home, "config.json"),
    CODELOOPS_URL: server.url,
    CODELOOPS_TOKEN: token,
    CODELOOPS_AGENT: "claude",
  }
})

afterAll(async () => {
  await server.stop()
  await rm(home, { recursive: true, force: true })
})

const cli = (args: string[], extra: Record<string, string> = {}, stdin?: string) =>
  runCli(args, { ...env, ...extra }, stdin)

describe("codeloops CLI", () => {
  test("help and usage errors", async () => {
    const help = await cli(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("codeloops pickup")
    expect((await cli(["frobnicate"])).code).toBe(2)
    expect((await cli(["save"])).stderr).toContain("--title")
    expect((await cli(["find", "--bogus"])).code).toBe(2)
    expect((await cli(["serve", "--signup", "sometimes"])).stderr).toContain("--signup must be invite or open")
  })

  test("every command has focused help with examples and exit codes", async () => {
    expect([...COMMAND_NAMES].sort()).toEqual([...DISPATCHED].sort())
    for (const name of COMMAND_NAMES) {
      const text = commandHelp(name) ?? ""
      expect(text).toStartWith(`usage: codeloops ${name}`)
      expect(text).toContain("Examples:\n  codeloops")
      expect(text).toContain("Exit codes:")
      expect(text).not.toContain("\u2014")
    }
    const connect = await cli(["connect", "--help"])
    expect(connect.code).toBe(0)
    expect(connect.stdout).toStartWith("usage: codeloops connect")
    expect(connect.stdout).not.toContain("codeloops pickup ID")
    expect((await cli(["help", "pickup"])).stdout).toStartWith("usage: codeloops pickup")
    expect((await cli(["help", "frobnicate"])).code).toBe(2)
  })

  test("prompt --skill prints the checked-in skill, which carries the same commands as prompt", async () => {
    const printed = await cli(["prompt", "--skill"])
    expect(printed.code).toBe(0)
    expect(printed.stdout).toBe(skill())
    expect(await readFile(SKILL_PATH, "utf8")).toBe(skill())
    expect(skill()).toStartWith("---\nname: codeloops\ndescription: ")
    const commandLine = agentPrompt()
      .split("\n")
      .find((line) => line.startsWith("- Pick a session up"))
    expect(skill()).toContain(commandLine ?? "missing")
  })

  test("save from a Claude-style JSONL transcript, then find, show, export, entries", async () => {
    const transcript = join(home, "claude.jsonl")
    await writeFile(
      transcript,
      [
        { type: "user", uuid: "u1", message: { role: "user", content: "Add rate limiting to the API" } },
        {
          type: "assistant",
          uuid: "a1",
          message: { role: "assistant", content: [{ type: "text", text: "Added a token bucket per key." }] },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    )
    const saved = await cli([
      "save",
      "--title",
      "Rate limiting",
      "--project",
      "api",
      "--tag",
      "infra",
      "--file",
      transcript,
    ])
    expect(saved.code).toBe(0)
    const id = saved.stdout.trim()
    expect(id).toMatch(/^ses_/)

    const found = await cli(["find", "rate", "limiting", "--json"])
    const sessions = JSON.parse(found.stdout) as Session[]
    expect(sessions.map((s) => s.id)).toContain(id)

    const shown = JSON.parse((await cli(["show", id, "--json"])).stdout) as Session
    expect(shown).toMatchObject({ title: "Rate limiting", project: "api", tags: ["infra"], entryCount: 2 })

    const exported = (await cli(["export", id])).stdout
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(exported.map((e) => [e.role, e.content])).toEqual([
      ["user", "Add rate limiting to the API"],
      ["assistant", "Added a token bucket per key."],
    ])
    // The original transcript line is preserved verbatim.
    expect(exported[1].data.uuid).toBe("a1")

    const entries = await cli(["entries", id, "--limit", "1"])
    expect(entries.stdout.trim().split("\n")).toHaveLength(1)
    expect(entries.stderr).toContain("--after 1")
  })

  test("append text, stdin, and NDJSON; handoff; pickup by id", async () => {
    const id = (await cli(["save", "--title", "Appendable"])).stdout.trim()
    expect((await cli(["append", id, "--role", "user", "first", "message"])).code).toBe(0)
    expect((await cli(["append", id, "--file", "-"], {}, "piped notes\nline two")).code).toBe(0)
    const ndjson = join(home, "more.ndjson")
    await writeFile(ndjson, '{"role":"assistant","content":"from ndjson"}\n{"kind":"tool","content":"ran tests"}\n')
    expect((await cli(["append", id, "--file", ndjson], { CODELOOPS_AGENT: "codex" })).code).toBe(0)
    expect((await cli(["handoff", id, "--note", "Ship it after review", "--to", "cursor"])).code).toBe(0)

    const pickup = await cli(["pickup", id, "--json"], { CODELOOPS_AGENT: "cursor" })
    const body = JSON.parse(pickup.stdout) as Pickup
    expect(body.entries.map((e) => `${e.kind}:${e.content}`)).toEqual([
      "message:first message",
      "note:piped notes\nline two",
      "message:from ndjson",
      "tool:ran tests",
      "handoff:Ship it after review",
    ])
    expect(body.session.agents).toEqual(["claude", "codex", "cursor"])

    const markdown = await cli(["pickup", id], { CODELOOPS_AGENT: "grok" })
    expect(markdown.stdout).toContain("## Handoff note from claude to cursor")
    expect(markdown.stdout).toContain("You are grok")
  })

  test("update archives and reopens; find --all sees archived", async () => {
    const id = (await cli(["save", "--title", "Archive me"])).stdout.trim()
    expect(JSON.parse((await cli(["update", id, "--archive"])).stdout).status).toBe("archived")
    expect((await cli(["find", "archive", "me"])).stdout).not.toContain(id)
    expect((await cli(["find", "archive", "me", "--all"])).stdout).toContain(id)
    expect(JSON.parse((await cli(["update", id, "--reopen", "--shared"])).stdout)).toMatchObject({
      status: "open",
      visibility: "tenant",
    })
  })

  test("query runs jq filters on the server", async () => {
    const out = await cli(["query", 'select(.title == "Rate limiting") | .entryCount'])
    expect(out.stdout.trim()).toBe("2")
    const entries = await cli(["query", "--scope", "entries", "--slurp", "map(.agent) | unique"])
    expect(JSON.parse(out.code === 0 ? entries.stdout : "null")).toEqual(["claude", "codex", "cursor", "grok"])
    expect((await cli(["query", "--scope", "nope", "."])).code).toBe(2)
    const bad = await cli(["query", "select("])
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain("InvalidQuery")
  })

  test("users and admin commands", async () => {
    const added = JSON.parse((await cli(["users", "add", "zoe", "--agent", "codex"])).stdout) as { token: string }
    const whoami = await cli(["whoami"], { CODELOOPS_TOKEN: added.token })
    expect(JSON.parse(whoami.stdout)).toMatchObject({ tenant: "acme", user: "zoe", role: "member", agent: "codex" })
    // The token's agent label is used when no --agent is given.
    const saved = await cli(["save", "--title", "Zoe work", "--json"], {
      CODELOOPS_TOKEN: added.token,
      CODELOOPS_AGENT: "",
    })
    expect(saved.code).toBe(0)
    expect((JSON.parse(saved.stdout) as Session).agent).toBe("codex")

    const data = ["--data", server.dataDir]
    expect((await cli(["admin", "tenant", "add", "initech", ...data])).code).toBe(0)
    expect((await cli(["admin", "tenants", ...data])).stdout.trim().split("\n")).toEqual(["acme", "initech"])
    const user = JSON.parse((await cli(["admin", "user", "add", "initech", "peter", "--admin", ...data])).stdout)
    expect(user).toMatchObject({ tenant: "initech", user: "peter", role: "admin" })
    // The running server sees the new user without a restart.
    expect((await cli(["whoami"], { CODELOOPS_TOKEN: user.token })).code).toBe(0)
    expect((await cli(["find"], { CODELOOPS_TOKEN: user.token })).stdout).toBe("")
    const extra = JSON.parse((await cli(["admin", "key", "issue", "initech", "peter", ...data])).stdout)
    expect((await cli(["admin", "key", "revoke", extra.keyId, ...data])).code).toBe(0)
    expect((await cli(["whoami"], { CODELOOPS_TOKEN: extra.token })).code).toBe(1)
  })

  test("init bootstraps a tenant and saves a private profile; login --token adds another", async () => {
    const dir = await tempDir("codeloops-init-")
    const config = join(dir, "config.json")
    const isolated = { HOME: dir, CODELOOPS_CONFIG: config, CODELOOPS_DATA: join(dir, "data"), USER: "Mat.Silva" }
    const first = await runCli(["init", "--json"], isolated)
    expect(first.code).toBe(0)
    const result = JSON.parse(first.stdout) as { tenant: string; user: string; token: string }
    expect(result).toMatchObject({ tenant: "personal", user: "mat.silva" })
    expect(JSON.parse(await readFile(config, "utf8"))).toEqual({
      current: "personal",
      profiles: {
        personal: { url: "http://127.0.0.1:4777", tenant: "personal", user: "mat.silva", token: result.token },
      },
    })
    expect((await stat(config)).mode & 0o777).toBe(0o600)
    // Running init again issues a fresh key instead of failing.
    const second = JSON.parse((await runCli(["init", "--json"], isolated)).stdout) as { token: string }
    expect(second.token).not.toBe(result.token)

    // login --token learns the tenant and user from the server and adds a profile.
    const key = env.CODELOOPS_TOKEN ?? ""
    expect((await runCli(["login", "--url", server.url, "--token", key], isolated)).code).toBe(0)
    const saved = JSON.parse(await readFile(config, "utf8"))
    expect(saved.current).toBe("acme")
    expect(Object.keys(saved.profiles).sort()).toEqual(["acme", "personal"])
    expect(saved.profiles.acme).toEqual({ url: server.url, tenant: "acme", user: "mat", token: key })
    await rm(dir, { recursive: true, force: true })
  })

  test("clear errors for a bad token or an unreachable server", async () => {
    const bad = await cli(["find"], { CODELOOPS_TOKEN: "cl_wrong" })
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain("Unauthorized")
    const down = await cli(["find"], { CODELOOPS_URL: "http://127.0.0.1:9" })
    expect(down.code).toBe(1)
    expect(down.stderr).toContain("codeloops find")
  })

  test("prompt prints agent instructions", async () => {
    const out = await cli(["prompt"])
    expect(out.stdout).toContain("codeloops pickup")
    expect(out.stdout).not.toContain("\u2014")
  })
})
