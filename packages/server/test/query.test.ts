import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Session } from "@codeloops/api"
import { Jq } from "@codeloops/server"

import { addUser, startServer, type TestServer } from "../../../test/helpers.ts"

let server: TestServer
let token: string
let alpha: Session
let beta: Session

const query = (body: Record<string, unknown>) => server.call("POST", "/v1/query", { token, body })

beforeAll(async () => {
  server = await startServer()
  token = await addUser(server.services, "acme", "mat")
  const make = async (body: Record<string, unknown>) =>
    (await server.call("POST", "/v1/sessions", { token, body })).body as Session
  alpha = await make({
    title: "Alpha",
    agent: "claude",
    project: "xyz",
    entries: [
      { role: "user", content: "plan the migration" },
      { role: "assistant", content: "plan written", model: "claude-opus-5-5" },
    ],
  })
  beta = await make({
    title: "Beta",
    agent: "codex",
    project: "other",
    entries: [{ role: "assistant", content: "beta reply" }],
  })
  await server.call("PATCH", `/v1/sessions/${beta.id}`, { token, body: { summary: "beta summary" } })
})

afterAll(() => server.stop())

describe("jq queries over NDJSON", () => {
  test("sessions scope streams folded session records", async () => {
    const response = await query({ scope: "sessions", filter: 'select(.project == "xyz") | {id, title, entryCount}' })
    expect(response.body).toEqual({ results: [{ id: alpha.id, title: "Alpha", entryCount: 2 }] })
  })

  test("entries scope streams session log lines across sessions", async () => {
    const response = await query({ scope: "entries", filter: 'select(.role == "assistant") | .content' })
    expect((response.body as { results: string[] }).results.sort()).toEqual(["beta reply", "plan written"])
  })

  test("entries can be limited to chosen sessions and slurped", async () => {
    const response = await query({
      scope: "entries",
      sessions: [alpha.id],
      slurp: true,
      filter: "{count: length, models: [.[].model | select(. != null)]}",
    })
    expect(response.body).toEqual({ results: [{ count: 2, models: ["claude-opus-5-5"] }] })
  })

  test("registry scope exposes the raw append-only events", async () => {
    const response = await query({ scope: "registry", filter: 'select(.op == "update") | {id, patch}' })
    expect(response.body).toEqual({ results: [{ id: beta.id, patch: { summary: "beta summary" } }] })
  })

  test("bad filters and runtime errors return InvalidQuery", async () => {
    const syntax = await query({ scope: "sessions", filter: "select(" })
    expect(syntax.status).toBe(400)
    expect(syntax.body).toMatchObject({ _tag: "InvalidQuery" })
    const runtime = await query({ scope: "sessions", filter: ".title + 1" })
    expect(runtime.status).toBe(400)
  })

  test("filters cannot load files or read the server environment", async () => {
    for (const filter of ['import "x" as $x; $x', 'include "x"; .', "input_filename", "get_search_list"]) {
      const response = await query({ scope: "sessions", filter })
      expect(response.status).toBe(400)
    }
    const env = await query({ scope: "sessions", filter: "$ENV | length", slurp: true })
    expect(env.body).toEqual({ results: [0] })
  })

  test("a filter that starts with a dash is not parsed as a flag", async () => {
    const response = await query({ scope: "sessions", filter: "-1", slurp: true })
    expect(response.body).toEqual({ results: [-1] })
  })

  test("runaway filters are stopped by the timeout", async () => {
    const jq = new Jq({ timeoutMs: 300 })
    await expect(jq.run("def f: f; f", [{}])).rejects.toMatchObject({ _tag: "InvalidQuery" })
  })
})
