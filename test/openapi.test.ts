import { describe, expect, test } from "bun:test"
import { readdir, readFile, rm } from "node:fs/promises"
import { join, relative } from "node:path"

import { generateClient } from "../scripts/gen-client.ts"
import { renderSpec, SPEC_PATH } from "../scripts/gen-openapi.ts"
import { ROOT, tempDir } from "./helpers.ts"

interface Operation {
  operationId: string
  summary?: string
  description?: string
  security?: unknown[]
  requestBody?: unknown
  responses: Record<string, { description?: string }>
  "x-codeSamples"?: { lang: string; label: string; source: string }[]
}

interface Spec {
  openapi: string
  info: { title: string; license?: { name: string } }
  servers?: { url: string }[]
  tags: { name: string; description?: string; externalDocs?: { url: string } }[]
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, unknown>; securitySchemes: Record<string, { type: string; scheme: string }> }
}

const spec = JSON.parse(renderSpec()) as Spec

const files = async (dir: string): Promise<string[]> => {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await files(path)))
    } else {
      out.push(path)
    }
  }
  return out.sort()
}

describe("OpenAPI generation", () => {
  test("the committed spec matches the contract (run `bun run gen` if this fails)", async () => {
    expect(await readFile(SPEC_PATH, "utf8")).toBe(renderSpec())
  })

  test("the spec is OpenAPI 3.1 with MIT license and signed requests as the only auth", () => {
    expect(spec.openapi).toBe("3.1.0")
    expect(spec.info.title).toBe("CodeLoops")
    expect(spec.info.license?.name).toBe("MIT")
    expect(Object.keys(spec.components.securitySchemes)).toEqual(["signed"])
    const signed = spec.components.securitySchemes.signed
    expect(signed?.type).toBe("http")
    expect(signed?.scheme).toBe("CodeLoops-Ed25519")
  })

  test("every operation is present with a stable operationId", () => {
    const operations = Object.entries(spec.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => `${method.toUpperCase()} ${path} ${op.operationId}`),
    )
    expect(operations.sort()).toEqual(
      [
        "GET / system.index",
        "GET /health system.health",
        "GET /v1/me sessions.me",
        "POST /v1/sessions sessions.create",
        "GET /v1/sessions sessions.list",
        "GET /v1/sessions/{id} sessions.get",
        "PATCH /v1/sessions/{id} sessions.update",
        "POST /v1/sessions/{id}/entries sessions.append",
        "GET /v1/sessions/{id}/entries sessions.entries",
        "GET /v1/sessions/{id}/ndjson sessions.ndjson",
        "POST /v1/sessions/{id}/handoff sessions.handoff",
        "POST /v1/sessions/{id}/pickup sessions.pickup",
        "POST /v1/pickup sessions.findAndPickup",
        "POST /v1/query sessions.query",
        "GET /v1/users users.list",
        "POST /v1/users users.create",
        "POST /v1/invites users.invite",
        "POST /v1/signup auth.signup",
        "POST /v1/login auth.login",
        "GET /v1/keys account.keys",
        "POST /v1/keys account.createKey",
        "POST /v1/keys/{id}/revoke account.revokeKey",
        "POST /v1/me/password account.setPassword",
      ].sort(),
    )
  })

  test("agents get a base URL and a summary for every operation", () => {
    expect(spec.servers?.[0]?.url).toBe("https://api.codeloops.ai")
    for (const methods of Object.values(spec.paths)) {
      for (const op of Object.values(methods)) {
        expect(op.summary?.length ?? 0).toBeGreaterThan(0)
      }
    }
  })

  test("the spec is append-only: no DELETE or PUT operations", () => {
    for (const methods of Object.values(spec.paths)) {
      expect(Object.keys(methods)).not.toContain("delete")
      expect(Object.keys(methods)).not.toContain("put")
    }
  })

  test("signup and login are public; every other /v1 operation requires a signed request and documents 401", () => {
    const pub = ["/v1/signup", "/v1/login"]
    for (const path of pub) {
      expect(spec.paths[path]?.post?.security ?? []).toEqual([])
    }
    for (const [path, methods] of Object.entries(spec.paths)) {
      if (!path.startsWith("/v1") || pub.includes(path)) {
        continue
      }
      for (const op of Object.values(methods)) {
        expect(op.security).toEqual([{ signed: [] }])
        expect(op.responses["401"]).toBeDefined()
      }
    }
  })

  test("the auth section teaches Ed25519 signing with one-time nonces", () => {
    const auth = spec.tags.find((tag) => tag.name === "auth")
    const guide = auth?.description ?? ""
    for (const text of [
      "Authorization: CodeLoops-Ed25519 Credential=tok_<id>, Timestamp=<unix seconds>, Nonce=<nonce>, Signature=<hex>",
      "CODELOOPS-ED25519\ntok_<id>\n<timestamp>\n<nonce>\n<METHOD>\n<path>",
      "once per key",
      "within 300 seconds",
      "$(codeloops sign GET /v1/me)",
      "https://codeloops.ai/signing.md",
    ]) {
      expect(guide).toContain(text)
    }
    expect(auth?.externalDocs?.url).toBe("https://codeloops.ai/signing.md")
  })

  test("every operation has a curl sample that signs exactly when the operation requires auth", () => {
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const samples = op["x-codeSamples"] ?? []
        expect(samples.map((sample) => sample.label)).toEqual(["curl"])
        const source = samples[0]?.source ?? ""
        const shellPath = path.replace(/\{(\w+)\}/g, (_, name: string) => `$${name.toUpperCase()}`)
        const quote = shellPath.includes("$") ? '"' : ""
        expect(source).toContain(`curl ${quote}https://api.codeloops.ai${shellPath}${quote}`)
        if ((op.security ?? []).length > 0) {
          expect(source).toContain(`-H "Authorization: $(codeloops sign ${method.toUpperCase()} ${quote}${shellPath}`)
          expect(source.includes("--file body.json")).toBe(op.requestBody !== undefined)
        } else {
          expect(source).not.toContain("Authorization")
        }
      }
    }
  })

  test("no stale auth: no Basic or bearer schemes or headers, and me and 401 describe signed requests", () => {
    expect(JSON.stringify(spec)).not.toMatch(/Authorization: (Basic|Bearer)/i)
    for (const scheme of Object.values(spec.components.securitySchemes)) {
      expect(["basic", "bearer"]).not.toContain(scheme.scheme.toLowerCase())
    }
    const me = spec.paths["/v1/me"]?.get
    expect(me?.description).toContain("signed this request")
    expect(me?.responses["401"]?.description).toContain("signed")
  })

  test("domain schemas are named components", () => {
    for (const name of [
      "Session",
      "Entry",
      "NewEntry",
      "Pickup",
      "Handoff",
      "QueryRequest",
      "Principal",
      "Signup",
      "Login",
      "ApiKey",
      "Invite",
    ]) {
      expect(spec.components.schemas[name]).toBeDefined()
    }
  })
})

describe("client generation", () => {
  test("the committed client matches a fresh generation from the spec (run `bun run gen` if this fails)", async () => {
    const out = await tempDir("codeloops-gen-")
    try {
      await generateClient(out)
      const committedDir = join(ROOT, "packages", "client", "src", "generated")
      const fresh = await files(out)
      const committed = await files(committedDir)
      expect(committed.map((path) => relative(committedDir, path))).toEqual(fresh.map((path) => relative(out, path)))
      for (const path of fresh) {
        expect(await readFile(join(committedDir, relative(out, path)), "utf8")).toBe(await readFile(path, "utf8"))
      }
    } finally {
      await rm(out, { recursive: true, force: true })
    }
  })
})
