import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { Principal, Session } from "@codeloops/api"
import {
  formatAuthorization,
  keyHash,
  newNonce,
  parseAuthorization,
  SIGNATURE_WINDOW_SECONDS,
  type SigningKey,
  signatureFor,
  signingKey,
  signRequest,
} from "@codeloops/api/signing"
import { CodeLoopsError, createCodeLoopsClient } from "@codeloops/client"
import { NonceCache } from "@codeloops/server"

import { addUser, runCli, startServer, type TestServer, tempDir } from "../../../test/helpers.ts"

const encoder = new TextEncoder()
const nowSeconds = () => Math.floor(Date.now() / 1000)

interface SendOptions {
  readonly method?: string
  readonly body?: unknown
  /** Sign this body instead of the one sent. */
  readonly signedBody?: unknown
  /** Sign this path instead of the one sent. */
  readonly signedPath?: string
  readonly timestamp?: number
  readonly nonce?: string
  /** Use this header verbatim. */
  readonly authorization?: string
}

/** A raw signed HTTP call, so tests control every field of the signature. */
const send = async (server: TestServer, key: SigningKey, path: string, options: SendOptions = {}) => {
  const method = options.method ?? "GET"
  const text = options.body === undefined ? "" : JSON.stringify(options.body)
  const signedText = options.signedBody === undefined ? text : JSON.stringify(options.signedBody)
  const authorization =
    options.authorization ??
    (await signRequest(key, {
      method,
      url: `${server.url}${options.signedPath ?? path}`,
      body: encoder.encode(signedText),
      ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
      ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    }))
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { authorization, ...(text === "" ? {} : { "content-type": "application/json" }) },
    ...(text === "" ? {} : { body: text }),
  })
  const body = (await response.json()) as Record<string, unknown>
  return { status: response.status, body, authorization }
}

const message = (body: Record<string, unknown>): string => String(body.message)

describe("signing primitives", () => {
  test("derivation is deterministic and matches a fixed vector", async () => {
    const apiKey = "cl_test-vector-key-000000000000000000000"
    const key = await signingKey(apiKey)
    expect(await signingKey(apiKey)).toEqual(key)
    expect(key.credential).toMatch(/^[0-9a-f]{32}$/)
    // The credential is not a prefix of the stored hash, so it reveals nothing the server stores.
    expect((await keyHash(apiKey)).startsWith(key.credential)).toBe(false)
    const signature = await signatureFor(key, {
      method: "post",
      url: "https://api.example.test/v1/sessions?limit=5",
      body: encoder.encode('{"title":"x"}'),
      timestamp: 1_800_000_000,
      nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    })
    expect(signature).toBe(FIXED_SIGNATURE)
    expect(key.credential).toBe(FIXED_CREDENTIAL)
  })

  test("nonces are 128-bit base64url and unique", () => {
    const seen = new Set(Array.from({ length: 1000 }, newNonce))
    expect(seen.size).toBe(1000)
    for (const nonce of seen) {
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/)
    }
  })

  test("headers round-trip and malformed ones are rejected", () => {
    const parts = {
      credential: "a".repeat(32),
      timestamp: 1_800_000_000,
      nonce: "n".repeat(22),
      signature: "b".repeat(64),
    }
    expect(parseAuthorization(formatAuthorization(parts))).toEqual(parts)
    expect(
      parseAuthorization(formatAuthorization(parts).replace("CodeLoops-HMAC-SHA256", "codeloops-hmac-sha256")),
    ).toEqual(parts)
    for (const bad of [
      `Bearer cl_x`,
      formatAuthorization({ ...parts, nonce: "short" }),
      formatAuthorization({ ...parts, nonce: "has spaces in it, lots" }),
      formatAuthorization({ ...parts, credential: "XYZ" }),
      formatAuthorization({ ...parts, signature: "b".repeat(63) }),
      formatAuthorization(parts).replace("Timestamp=1800000000", "Timestamp=-5"),
      `${formatAuthorization(parts)}, Extra=1`,
      formatAuthorization(parts).replace(", Signature=", ", Credential="),
    ]) {
      expect(parseAuthorization(bad)).toBeUndefined()
    }
  })

  test("the nonce cache rejects reuse, frees expired nonces, and reports when full", () => {
    const cache = new NonceCache(2)
    const t = nowSeconds()
    expect(cache.use("k1", "n1", t, t)).toBe("ok")
    expect(cache.use("k1", "n1", t, t)).toBe("replayed")
    // Nonces are scoped per key.
    expect(cache.use("k2", "n1", t, t)).toBe("ok")
    expect(cache.use("k1", "n2", t, t)).toBe("full")
    // Once the first nonces leave the window they no longer hold space.
    const later = t + SIGNATURE_WINDOW_SECONDS + 1
    expect(cache.use("k1", "n2", later, later)).toBe("ok")
    expect(cache.size).toBe(1)
  })
})

describe("signed requests (auth any)", () => {
  let server: TestServer
  let token: string
  let key: SigningKey

  beforeAll(async () => {
    server = await startServer()
    token = await addUser(server.services, "acme", "mat", "admin")
    key = await signingKey(token)
  })

  afterAll(async () => {
    await server.stop()
  })

  test("a signed request authenticates without sending the API key", async () => {
    const response = await send(server, key, "/v1/me")
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ tenant: "acme", user: "mat", role: "admin" })
    expect((response.body as Principal).keyId).toMatch(/^tok_/)
    expect(response.authorization).not.toContain(token)
    expect(response.authorization).not.toContain(await keyHash(token))
  })

  test("signed POST bodies are covered by the signature", async () => {
    const created = await send(server, key, "/v1/sessions", {
      method: "POST",
      body: { title: "signed", agent: "claude" },
    })
    expect(created.status).toBe(201)
    expect((created.body as Session).title).toBe("signed")

    const tampered = await send(server, key, "/v1/sessions", {
      method: "POST",
      body: { title: "tampered", agent: "claude" },
      signedBody: { title: "signed", agent: "claude" },
    })
    expect(tampered.status).toBe(401)
    expect(message(tampered.body)).toContain("signature does not match")
  })

  test("a replayed request is rejected", async () => {
    const nonce = newNonce()
    const first = await send(server, key, "/v1/me", { nonce })
    expect(first.status).toBe(200)
    const replay = await send(server, key, "/v1/me", { authorization: first.authorization })
    expect(replay.status).toBe(401)
    expect(message(replay.body)).toContain("nonce already used")
    // Re-signing with the same nonce is a replay too, even with a new timestamp.
    const reused = await send(server, key, "/v1/me", { nonce, timestamp: nowSeconds() + 1 })
    expect(reused.status).toBe(401)
    expect(message(reused.body)).toContain("nonce already used")
  })

  test("a replayed write is rejected and appends nothing", async () => {
    const created = await send(server, key, "/v1/sessions", { method: "POST", body: { title: "once", agent: "a" } })
    const id = (created.body as Session).id
    const append = await send(server, key, `/v1/sessions/${id}/entries`, {
      method: "POST",
      body: { agent: "a", entries: [{ content: "hello" }] },
    })
    expect(append.status).toBe(201)
    const replay = await send(server, key, `/v1/sessions/${id}/entries`, {
      method: "POST",
      body: { agent: "a", entries: [{ content: "hello" }] },
      authorization: append.authorization,
    })
    expect(replay.status).toBe(401)
    const session = await send(server, key, `/v1/sessions/${id}`)
    expect((session.body as Session).entryCount).toBe(1)
  })

  test("stale and future timestamps are rejected", async () => {
    for (const timestamp of [
      nowSeconds() - SIGNATURE_WINDOW_SECONDS - 5,
      nowSeconds() + SIGNATURE_WINDOW_SECONDS + 5,
    ]) {
      const response = await send(server, key, "/v1/me", { timestamp })
      expect(response.status).toBe(401)
      expect(message(response.body)).toContain("outside the 300s window")
    }
  })

  test("requests signed before the server started are rejected, closing the restart replay gap", async () => {
    const response = await send(server, key, "/v1/me", { timestamp: server.services.nonces.startedAt - 1 })
    expect(response.status).toBe(401)
    expect(message(response.body)).toContain("predates the server start")
  })

  test("signatures bind the method, path, and query", async () => {
    const path = await send(server, key, "/v1/sessions?limit=1", { signedPath: "/v1/sessions?limit=2" })
    expect(path.status).toBe(401)
    const route = await send(server, key, "/v1/keys", { signedPath: "/v1/me" })
    expect(route.status).toBe(401)
    const auth = await signRequest(key, { method: "GET", url: `${server.url}/v1/sessions`, body: new Uint8Array() })
    const method = await send(server, key, "/v1/sessions", {
      method: "POST",
      body: { title: "x", agent: "a" },
      authorization: auth,
    })
    expect(method.status).toBe(401)
  })

  test("a forged signature does not spend the nonce", async () => {
    const nonce = newNonce()
    const parts = parseAuthorization(
      await signRequest(key, { method: "GET", url: `${server.url}/v1/me`, body: new Uint8Array(), nonce }),
    )
    if (parts === undefined) {
      throw new Error("unparseable signature")
    }
    const forged = await send(server, key, "/v1/me", {
      authorization: formatAuthorization({ ...parts, signature: "0".repeat(64) }),
    })
    expect(forged.status).toBe(401)
    expect((await send(server, key, "/v1/me", { nonce })).status).toBe(200)
  })

  test("malformed headers, unknown keys, and wrong keys are rejected", async () => {
    const malformed = await send(server, key, "/v1/me", {
      authorization: "CodeLoops-HMAC-SHA256 Credential=abc, Nonce=x",
    })
    expect(malformed.status).toBe(401)
    expect(message(malformed.body)).toContain("malformed")

    const stranger = await signingKey("cl_not-a-real-key-00000000000000000000")
    const unknown = await send(server, stranger, "/v1/me")
    expect(unknown.status).toBe(401)
    expect(message(unknown.body)).toContain("unknown or revoked")

    const wrongSecret = { credential: key.credential, secret: stranger.secret }
    const wrong = await send(server, wrongSecret, "/v1/me")
    expect(wrong.status).toBe(401)
    expect(message(wrong.body)).toContain("signature does not match")
  })

  test("revoked keys cannot sign", async () => {
    const issued = await server.services.directory.issueToken("acme", "mat", "temp")
    const temp = await signingKey(issued.token)
    expect((await send(server, temp, "/v1/me")).status).toBe(200)
    await server.services.directory.revokeToken(issued.keyId)
    const revoked = await send(server, temp, "/v1/me")
    expect(revoked.status).toBe(401)
    expect(message(revoked.body)).toContain("unknown or revoked")
  })

  test("bearer tokens keep working while auth is any", async () => {
    const response = await server.call("GET", "/v1/me", { token })
    expect(response.status).toBe(200)
    expect((await server.call("GET", "/health")).body).toMatchObject({ auth: "any" })
  })

  test("the client signs by default and can fall back to bearer", async () => {
    const headers: string[] = []
    const spy: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        headers.push(new Request(input, init).headers.get("authorization") ?? "")
        return fetch(input, init)
      },
      { preconnect: fetch.preconnect },
    )
    const signed = createCodeLoopsClient({ baseUrl: server.url, token, fetch: spy })
    const session = await signed.create({ title: "client", agent: "claude" })
    await signed.append(session.id, { agent: "claude", entries: [{ content: "hi" }] })
    expect((await signed.me()).user).toBe("mat")
    const bearer = createCodeLoopsClient({ baseUrl: server.url, token, fetch: spy, auth: "bearer" })
    expect((await bearer.me()).user).toBe("mat")
    expect(headers.slice(0, 3).every((h) => h.startsWith("CodeLoops-HMAC-SHA256 "))).toBe(true)
    expect(headers.slice(0, 3).some((h) => h.includes(token))).toBe(false)
    expect(new Set(headers.slice(0, 3).map((h) => parseAuthorization(h)?.nonce)).size).toBe(3)
    expect(headers[3]).toBe(`Bearer ${token}`)
  })
})

describe("signed-only servers (auth signed)", () => {
  let server: TestServer
  let token: string

  beforeAll(async () => {
    server = await startServer({ auth: "signed" })
    token = await addUser(server.services, "acme", "mat", "admin")
  })

  afterAll(async () => {
    await server.stop()
  })

  test("health reports the mode", async () => {
    expect((await server.call("GET", "/health")).body).toMatchObject({ auth: "signed" })
  })

  test("bearer tokens are rejected with an upgrade hint; signed requests pass", async () => {
    const bearer = await server.call("GET", "/v1/me", { token })
    expect(bearer.status).toBe(401)
    expect(message(bearer.body as Record<string, unknown>)).toContain("only accepts signed requests")
    expect((await send(server, await signingKey(token), "/v1/me")).status).toBe(200)
    await expect(createCodeLoopsClient({ baseUrl: server.url, token, auth: "bearer" }).me()).rejects.toBeInstanceOf(
      CodeLoopsError,
    )
    expect((await createCodeLoopsClient({ baseUrl: server.url, token }).me()).user).toBe("mat")
  })

  test("signup and login stay public", async () => {
    await server.services.directory.setPassword("acme", "mat", "correct horse")
    const login = await server.call("POST", "/v1/login", {
      body: { tenant: "acme", user: "mat", password: "correct horse", agent: "codex" },
    })
    expect(login.status).toBe(200)
  })

  test("the CLI works against a signed-only server", async () => {
    const home = await tempDir("codeloops-signed-cli-")
    const env = {
      HOME: home,
      CODELOOPS_CONFIG: join(home, "config.json"),
      CODELOOPS_URL: server.url,
      CODELOOPS_TOKEN: token,
      CODELOOPS_AGENT: "claude",
    }
    const saved = await runCli(["save", "--title", "signed cli", "--json"], env, "hello from a signed CLI")
    expect(saved.code).toBe(0)
    const found = await runCli(["find", "signed", "--json"], env)
    expect(found.code).toBe(0)
    expect(found.stdout).toContain("signed cli")
    const legacy = await runCli(["find", "signed"], { ...env, CODELOOPS_CLIENT_AUTH: "bearer" })
    expect(legacy.code).not.toBe(0)
    expect(legacy.stderr).toContain("only accepts signed requests")
  })
})

const FIXED_CREDENTIAL = "4556bc150ebcec12b5985e1b057d6157"
const FIXED_SIGNATURE = "629eb8b1051c88b7cf95537d572d8957aec357f2243c181a0410c192356c2367"
