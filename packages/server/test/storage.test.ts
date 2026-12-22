import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Entry, Principal } from "@codeloops/api"
import { appendLines, Layout, readLines, SessionStore } from "@codeloops/server"

import { tempDir } from "../../../test/helpers.ts"

const mat: Principal = { tenant: "acme", user: "mat", role: "admin" }

let dir: string
let layout: Layout
let store: SessionStore

beforeEach(async () => {
  dir = await tempDir()
  layout = new Layout(dir)
  store = new SessionStore(layout)
})

afterEach(() => rm(dir, { recursive: true, force: true }))

const jqFile = async (filter: string, path: string, slurp = false): Promise<string> => {
  const proc = Bun.spawn(["jq", "-c", ...(slurp ? ["-s"] : []), filter, path], { stdout: "pipe", stderr: "pipe" })
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(code).toBe(0)
  return out.trim()
}

describe("NDJSON storage", () => {
  test("each session is an NDJSON log with one entry per line, in the documented layout", async () => {
    const session = await store.create(mat, {
      title: "Layout check",
      agent: "claude",
      entries: [
        { role: "user", content: "first" },
        { role: "assistant", content: "second\nwith a newline" },
      ],
    })
    const log = await readFile(join(dir, "tenants", "acme", "sessions", `${session.id}.ndjson`), "utf8")
    const lines = log.trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    const parsed = lines.map((line) => JSON.parse(line) as Entry)
    expect(parsed.map((entry) => entry.seq)).toEqual([1, 2])
    expect(parsed[1]?.content).toBe("second\nwith a newline")
    const registry = await readLines(join(dir, "tenants", "acme", "registry.ndjson"))
    expect(registry).toHaveLength(1)
    expect(registry[0]).toMatchObject({ op: "create", id: session.id, owner: "mat", agent: "claude" })
  })

  test("the files on disk are queryable with the jq CLI directly", async () => {
    const session = await store.create(mat, {
      title: "Queryable",
      agent: "codex",
      entries: [
        { role: "user", content: "add retries" },
        { role: "assistant", content: "retries added" },
      ],
    })
    await store.append(mat, session.id, "grok", [{ kind: "note", content: "reviewed" }])
    const log = layout.sessionLog("acme", session.id)
    expect(await jqFile('select(.role == "assistant") | .content', log)).toBe('"retries added"')
    expect(await jqFile("[.[].agent] | unique", log, true)).toBe('["codex","grok"]')
    expect(await jqFile('select(.op == "create") | .session.title', layout.registry("acme"))).toBe('"Queryable"')
  })

  test("metadata updates and appends never rewrite earlier bytes", async () => {
    const session = await store.create(mat, {
      title: "Original title",
      agent: "claude",
      entries: [{ content: "one" }],
    })
    const registryBefore = await readFile(layout.registry("acme"), "utf8")
    const logBefore = await readFile(layout.sessionLog("acme", session.id), "utf8")

    await store.update(mat, session.id, { title: "Renamed", status: "archived" })
    await store.append(mat, session.id, "codex", [{ content: "two" }])

    const registryAfter = await readFile(layout.registry("acme"), "utf8")
    const logAfter = await readFile(layout.sessionLog("acme", session.id), "utf8")
    expect(registryAfter.startsWith(registryBefore)).toBe(true)
    expect(logAfter.startsWith(logBefore)).toBe(true)
    expect(registryAfter.trimEnd().split("\n")).toHaveLength(2)
    expect(JSON.parse(registryAfter.trimEnd().split("\n")[1] ?? "{}")).toMatchObject({
      op: "update",
      patch: { title: "Renamed", status: "archived" },
    })

    const current = await store.get(mat, session.id)
    expect(current.title).toBe("Renamed")
    expect(current.status).toBe("archived")
    expect(current.entryCount).toBe(2)
  })

  test("archived sessions are hidden by default but never deleted", async () => {
    const session = await store.create(mat, { title: "Old work", agent: "claude" })
    await store.update(mat, session.id, { status: "archived" })
    expect(await store.list(mat)).toHaveLength(0)
    expect((await store.list(mat, { status: "all" })).map((s) => s.id)).toEqual([session.id])
    expect((await store.get(mat, session.id)).status).toBe("archived")
  })

  test("the store has no delete operation", () => {
    const methods = Object.getOwnPropertyNames(SessionStore.prototype)
    expect(methods.filter((name) => /delete|remove|destroy|purge|truncate/i.test(name))).toEqual([])
  })

  test("state survives a restart: a new store folds the same files", async () => {
    const session = await store.create(mat, { title: "Durable", agent: "claude", tags: ["a"] })
    await store.update(mat, session.id, { tags: ["a", "b"], summary: "kept" })
    await store.handoff(mat, session.id, { agent: "claude", note: "over to you", to: "codex" })
    const reopened = new SessionStore(new Layout(dir))
    const loaded = await reopened.get(mat, session.id)
    expect(loaded).toEqual(await store.get(mat, session.id))
    expect(loaded.handoff).toMatchObject({ from: "claude", to: "codex", note: "over to you", seq: 1 })
    expect(loaded.tags).toEqual(["a", "b"])
  })

  test("concurrent appends get unique, gapless sequence numbers", async () => {
    const session = await store.create(mat, { title: "Busy", agent: "claude" })
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        store.append(mat, session.id, index % 2 === 0 ? "claude" : "codex", [{ content: `entry ${index}` }]),
      ),
    )
    const lines = (await readLines(layout.sessionLog("acme", session.id))) as Entry[]
    expect(lines.map((entry) => entry.seq)).toEqual(Array.from({ length: 25 }, (_, index) => index + 1))
    expect((await store.get(mat, session.id)).entryCount).toBe(25)
  })

  test("a torn trailing write is isolated and later appends stay readable", async () => {
    const path = join(dir, "torn.ndjson")
    await appendLines(path, [{ n: 1 }])
    await writeFile(path, '{"n":1}\n{"n":2,"tru', { flag: "w" })
    await appendLines(path, [{ n: 3 }])
    expect(await readFile(path, "utf8")).toBe('{"n":1}\n{"n":2,"tru\n{"n":3}\n')
    expect(await readLines(path)).toEqual([{ n: 1 }, { n: 3 }])
  })

  test("source payloads are stored verbatim", async () => {
    const original = { type: "assistant", message: { content: [{ type: "text", text: "hi" }] }, uuid: "abc" }
    const session = await store.create(mat, {
      title: "Payloads",
      agent: "claude",
      entries: [{ content: "hi", role: "assistant", data: original, sourceId: "abc", model: "claude-opus-5-5" }],
    })
    const [entry] = (await readLines(layout.sessionLog("acme", session.id))) as Entry[]
    expect(entry?.data).toEqual(original)
    expect(entry).toMatchObject({ sourceId: "abc", model: "claude-opus-5-5", author: "mat", agent: "claude" })
  })
})
