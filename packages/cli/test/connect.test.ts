/**
 * Agent-first onboarding through the real CLI. Each "machine" is its own
 * isolated HOME and config file; nothing touches the developer's config.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Principal, Session } from "@codeloops/client"

import { type CliResult, runCli, startServer, type TestServer, tempDir } from "../../../test/helpers.ts"

interface Config {
  current?: string
  profiles: Record<
    string,
    { url: string; tenant: string; user: string; token: string; agents?: Record<string, string> }
  >
}

let server: TestServer
let closed: TestServer
const homes: string[] = []

beforeAll(async () => {
  server = await startServer({ signup: "open" })
  closed = await startServer()
})

afterAll(async () => {
  await server.stop()
  await closed.stop()
  await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })))
})

/** A fresh machine: its own HOME and config, no API key in the environment. */
const machine = async (url?: string) => {
  const home = await tempDir("codeloops-connect-")
  homes.push(home)
  const env = {
    HOME: home,
    CODELOOPS_CONFIG: join(home, "config.json"),
    ...(url === undefined ? {} : { CODELOOPS_URL: url }),
  }
  return {
    run: (args: string[], extra: Record<string, string> = {}, stdin?: string): Promise<CliResult> =>
      runCli(args, { ...env, ...extra }, stdin),
    config: async () => JSON.parse(await readFile(env.CODELOOPS_CONFIG, "utf8")) as Config,
    saveConfig: (config: Config) => writeFile(env.CODELOOPS_CONFIG, JSON.stringify(config)),
  }
}

const ok = (result: CliResult): CliResult => {
  if (result.code !== 0) {
    throw new Error(`exit ${result.code}: ${result.stderr}`)
  }
  return result
}

const whoami = async (m: Awaited<ReturnType<typeof machine>>, extra: Record<string, string> = {}) =>
  JSON.parse(ok(await m.run(["whoami"], extra)).stdout) as Principal

describe("codeloops connect", () => {
  test("an agent connects itself to a named tenant and gets its own key and instructions", async () => {
    const laptop = await machine(server.url)
    const connect = ok(
      await laptop.run(
        ["connect", "--tenant", "silvabyte", "--user", "mat", "--agent", "claude", "--password", "-"],
        {},
        "s3cret-pass\n",
      ),
    )
    // The agent instructions are printed, filled in for this connection.
    expect(connect.stdout).toContain("codeloops connect --tenant silvabyte --user mat --agent claude")
    expect(connect.stdout).toContain("codeloops pickup")
    expect(connect.stdout).not.toContain("\u2014")
    expect(connect.stderr).toContain("connected to")
    expect(connect.stderr).toContain("in tenant silvabyte")

    const config = await laptop.config()
    expect(config.current).toBe("silvabyte")
    const profile = config.profiles.silvabyte
    expect(profile).toMatchObject({ url: server.url, tenant: "silvabyte", user: "mat" })
    expect(profile?.agents?.claude).toStartWith("cl_")
    expect(profile?.agents?.claude).not.toBe(profile?.token)

    // Commands from that agent use the agent's own key.
    expect(await whoami(laptop, { CODELOOPS_AGENT: "claude" })).toMatchObject({
      tenant: "silvabyte",
      user: "mat",
      role: "admin",
      agent: "claude",
    })
  })

  test("a second agent on the same machine joins with no secret and shares the session network", async () => {
    const laptop = await machine(server.url)
    ok(await laptop.run(["connect", "--tenant", "silvabyte", "--user", "mat", "--password", "s3cret-pass"]))
    const codex = ok(
      await laptop.run(["connect", "--tenant", "silvabyte", "--user", "mat", "--agent", "codex", "--json"]),
    )
    expect(JSON.parse(codex.stdout)).toMatchObject({
      tenant: "silvabyte",
      user: "mat",
      agent: "codex",
      via: "saved login",
    })

    const id = ok(
      await laptop.run(["save", "--title", "Silvabyte side project", "--note", "next: tests"], {
        CODELOOPS_AGENT: "codex",
      }),
    ).stdout.trim()
    const grok = ok(await laptop.run(["connect", "--tenant", "silvabyte", "--user", "mat", "--agent", "grok"]))
    expect(grok.stderr).toContain("via saved login")
    const picked = ok(await laptop.run(["pickup", "silvabyte side project", "--json"], { CODELOOPS_AGENT: "grok" }))
    expect((JSON.parse(picked.stdout) as { session: Session }).session.id).toBe(id)

    // Reconnecting reuses the agent's key instead of minting another.
    const before = (await laptop.config()).profiles.silvabyte?.agents?.codex
    ok(await laptop.run(["connect", "--tenant", "silvabyte", "--user", "mat", "--agent", "codex"]))
    expect((await laptop.config()).profiles.silvabyte?.agents?.codex).toBe(before)
  })

  test("personal and company tenants side by side, selected by --tenant or CODELOOPS_TENANT", async () => {
    const laptop = await machine(server.url)
    ok(
      await laptop.run([
        "connect",
        "--tenant",
        "silvabyte",
        "--user",
        "mat",
        "--agent",
        "claude",
        "--password",
        "s3cret-pass",
      ]),
    )
    ok(await laptop.run(["connect", "--tenant", "dovenmuehle", "--user", "mat", "--agent", "claude"]))
    expect((await laptop.config()).current).toBe("dovenmuehle")

    ok(await laptop.run(["save", "--title", "Loan pipeline", "--shared"], { CODELOOPS_AGENT: "claude" }))
    const work = ok(await laptop.run(["find", "--json"], { CODELOOPS_AGENT: "claude" })).stdout
    expect((JSON.parse(work) as Session[]).map((s) => s.title)).toEqual(["Loan pipeline"])

    const personal = (env: Record<string, string>, args: string[] = []) =>
      laptop.run(["find", "--json", ...args], { CODELOOPS_AGENT: "claude", ...env })
    for (const result of [
      await personal({}, ["--tenant", "silvabyte"]),
      await personal({ CODELOOPS_TENANT: "silvabyte" }),
    ]) {
      const titles = (JSON.parse(ok(result).stdout) as Session[]).map((s) => s.title)
      expect(titles).toContain("Silvabyte side project")
      expect(titles).not.toContain("Loan pipeline")
    }

    ok(await laptop.run(["use", "silvabyte"]))
    expect((await whoami(laptop)).tenant).toBe("silvabyte")
    const missing = await laptop.run(["find"], { CODELOOPS_TENANT: "nope" })
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain("codeloops connect --tenant nope")
  })

  test("an admin invite onboards a new user's agent on another machine", async () => {
    // A stranger cannot claim an existing tenant; connect explains how to join.
    const stranger = await machine(server.url)
    const refused = await stranger.run(["connect", "--tenant", "silvabyte", "--user", "mat"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("already exists")
    expect(refused.stderr).toContain("codeloops invite --for mat")

    // Mat, an admin of silvabyte, invites alice.
    const admin = await machine(server.url)
    ok(await admin.run(["connect", "--tenant", "silvabyte", "--user", "mat", "--password", "s3cret-pass"]))
    const invited = ok(await admin.run(["invite", "--for", "alice"]))
    const prompt = invited.stdout.trim()
    expect(prompt).toStartWith("Connect yourself to CodeLoops: run `codeloops connect")
    const command = /`codeloops (connect [^`]+)`/.exec(prompt)?.[1]
    expect(command).toContain("--tenant silvabyte --user alice --invite clinv_")

    // The agent runs exactly what the prompt says, naming itself.
    const args = (command ?? "").replace("<your agent name>", "cursor").split(" ")
    // No CODELOOPS_URL here: the server comes from the prompt.
    const desktop = await machine()
    const joined = ok(await desktop.run(args))
    expect(joined.stdout).toContain("--tenant silvabyte --user alice --agent cursor")
    expect(await whoami(desktop, { CODELOOPS_AGENT: "cursor" })).toMatchObject({
      tenant: "silvabyte",
      user: "alice",
      role: "member",
      agent: "cursor",
    })
    // Invites are single use.
    const again = await (await machine(server.url)).run(args)
    expect(again.code).toBe(1)
    expect(again.stderr).toContain("Forbidden")
  })

  test("keys, logout, and passwd", async () => {
    const laptop = await machine(server.url)
    ok(await laptop.run(["connect", "--tenant", "keys-co", "--user", "kim", "--agent", "claude"]))
    ok(await laptop.run(["passwd"], { CODELOOPS_PASSWORD: "kims-password" }))
    const created = JSON.parse(ok(await laptop.run(["keys", "create", "--agent", "ci"])).stdout) as { keyId: string }
    const listed = ok(await laptop.run(["keys", "--json"])).stdout
    expect((JSON.parse(listed) as Array<{ id: string; agent?: string }>).map((k) => k.agent ?? null).sort()).toEqual(
      ["ci", "claude", null].sort(),
    )
    ok(await laptop.run(["keys", "revoke", created.keyId]))

    const saved = (await laptop.config()).profiles["keys-co"]
    ok(await laptop.run(["logout"]))
    expect((await laptop.config()).profiles["keys-co"]).toBeUndefined()
    for (const token of [saved?.token ?? "", saved?.agents?.claude ?? ""]) {
      expect((await server.call("GET", "/v1/me", { token })).status).toBe(401)
    }

    // The password still works from a new machine.
    const other = await machine(server.url)
    const back = ok(
      await other.run(["login", "--tenant", "keys-co", "--user", "kim", "--password", "-"], {}, "kims-password\n"),
    )
    expect(back.stderr).toContain("via password")
  })

  test("a new tenant without --password gets a recovery password, shown once, that logs in elsewhere", async () => {
    const laptop = await machine(server.url)
    const created = ok(await laptop.run(["connect", "--tenant", "recover-co", "--user", "ria", "--agent", "codex"]))
    const recovery = created.stderr.match(/shown once:\n\n {2}(\S+)\n/)?.[1]
    expect(recovery?.length).toBe(24)
    expect(created.stdout).not.toContain(recovery ?? "missing")
    const again = ok(await laptop.run(["connect", "--tenant", "recover-co", "--user", "ria", "--agent", "codex"]))
    expect(again.stderr).not.toContain("shown once")
    const other = await machine(server.url)
    const back = ok(
      await other.run(["login", "--tenant", "recover-co", "--user", "ria", "--password", "-"], {}, `${recovery}\n`),
    )
    expect(back.stderr).toContain("via password")
  })

  test("--write-instructions appends the instructions once and connect suggests a next step", async () => {
    const laptop = await machine(server.url)
    const repo = await tempDir("codeloops-repo-")
    homes.push(repo)
    const file = join(repo, "AGENTS.md")
    await writeFile(file, "# Repo rules\n")
    const args = ["connect", "--tenant", "teach-co", "--user", "tea", "--agent", "claude", "--password", "tea-password"]
    const first = ok(await laptop.run([...args, "--write-instructions", file]))
    expect(first.stderr).toContain(`appended CodeLoops instructions to ${file}`)
    expect(first.stderr).toContain('Next: codeloops save --agent claude --title "first session"')
    ok(await laptop.run([...args, "--write-instructions", file]))
    const text = await readFile(file, "utf8")
    expect(text).toStartWith("# Repo rules\n\n## CodeLoops")
    expect(text.split("## CodeLoops").length).toBe(2)
    expect(text).toContain("--tenant teach-co")
  })

  test("example tenant names are refused with a hint", async () => {
    const laptop = await machine(server.url)
    const result = await laptop.run(["connect", "--tenant", "acme", "--user", "you", "--agent", "claude"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("reserved for examples")
  })

  test("invite-only servers refuse open signup and say how to join", async () => {
    const laptop = await machine(closed.url)
    const result = await laptop.run(["connect", "--tenant", "newco", "--user", "mat", "--agent", "claude"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("invite-only")
    expect(await closed.services.directory.hasTenant("newco")).toBe(false)
  })

  test("upgrading: saved keys from before request signing are replaced by logging in again", async () => {
    const laptop = await machine(server.url)
    const args = ["connect", "--tenant", "upgrade", "--user", "mat", "--agent", "claude"]
    ok(await laptop.run([...args, "--password", "-"], {}, "upgrade-pass\n"))
    const config = await laptop.config()
    // An HMAC-era key has the same shape as an Ed25519 key, so only the server can tell it is stale.
    const legacy = "cl_000000000000000000legacy_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    const profile = config.profiles.upgrade
    if (profile === undefined) {
      throw new Error("no upgrade profile")
    }
    await laptop.saveConfig({
      ...config,
      profiles: { ...config.profiles, upgrade: { ...profile, token: legacy, agents: { claude: legacy } } },
    })

    const stale = await laptop.run(["whoami"])
    expect(stale.code).toBe(1)
    expect(stale.stderr).toContain("get a new one with codeloops connect or codeloops login")

    ok(await laptop.run([...args, "--password", "-"], {}, "upgrade-pass\n"))
    const upgraded = (await laptop.config()).profiles.upgrade
    expect(upgraded?.token).not.toBe(legacy)
    expect(upgraded?.agents?.claude).not.toBe(legacy)
    expect(await whoami(laptop)).toMatchObject({ tenant: "upgrade", user: "mat" })
    expect(await whoami(laptop, { CODELOOPS_AGENT: "claude" })).toMatchObject({ agent: "claude" })
  })
})
