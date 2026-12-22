import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFile, chmod, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Principal, Session } from "@codeloops/api"
import {
  formatApiKey,
  formatAuthorization,
  newNonce,
  newSecret,
  parseApiKey,
  parseAuthorization,
  SIGNATURE_WINDOW_SECONDS,
  type SigningKey,
  signatureFor,
  signRequest,
} from "@codeloops/api/signing"
import { CodeLoopsError, createCodeLoopsClient } from "@codeloops/client"
import { Directory, Layout, NonceCache, Vault } from "@codeloops/server"

import { addUser, runCli, startServer, type TestServer, tempDir } from "../../../test/helpers.ts"

const encoder = new TextEncoder()
const nowSeconds = () => Math.floor(Date.now() / 1000)

const keyOf = (apiKey: string): SigningKey => {
  const key = parseApiKey(apiKey)
  if (key === undefined) {
    throw new Error("not an API key")
  }
  return key
}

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
  const headers: Record<string, string> = text === "" ? {} : { "content-type": "application/json" }
  if (authorization !== "") {
    headers.authorization = authorization
  }
  const response = await fetch(`${server.url}${path}`, { method, headers, ...(text === "" ? {} : { body: text }) })
  const body = (await response.json()) as Record<string, unknown>
  return { status: response.status, body, authorization }
}

const message = (body: Record<string, unknown>): string => String(body.message)

describe("API keys and signatures", () => {
  test("a fixed test vector, cross-checked with openssl", async () => {
    const key = { keyId: "tok_000000000000000000000000", secret: Uint8Array.from({ length: 32 }, (_, i) => i) }
    expect(formatApiKey(key)).toBe(VECTOR_KEY)
    expect(parseApiKey(VECTOR_KEY)).toEqual(key)
    const signature = await signatureFor(key, {
      method: "post",
      url: "https://api.example.test/v1/sessions?limit=5",
      body: encoder.encode('{"title":"x"}'),
      timestamp: 1_800_000_000,
      nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    })
    expect(signature).toBe(VECTOR_SIGNATURE)
  })

  test("only well-formed keys parse; keys from before request signing do not", () => {
    const key = formatApiKey({ keyId: "tok_0abc0abc0abc0abc0abc0abc", secret: newSecret() })
    expect(parseApiKey(key)?.keyId).toBe("tok_0abc0abc0abc0abc0abc0abc")
    for (const bad of [
      "cl_YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo0", // the old bearer format
      key.slice(0, -1),
      `${key}A`,
      key.replace("cl_", "ck_"),
      key.replace("cl_0abc", "cl_0ABC"),
      // A non-canonical spelling of the same 32 bytes.
      VECTOR_KEY.replace(/8$/, "9"),
    ]) {
      expect(parseApiKey(bad)).toBeUndefined()
    }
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
      credential: "tok_000000000000000000000000",
      timestamp: 1_800_000_000,
      nonce: "n".repeat(22),
      signature: "b".repeat(64),
    }
    expect(parseAuthorization(formatAuthorization(parts))).toEqual(parts)
    expect(
      parseAuthorization(formatAuthorization(parts).replace("CodeLoops-HMAC-SHA256", "codeloops-hmac-sha256")),
    ).toEqual(parts)
    for (const bad of [
      "",
      `Bearer ${VECTOR_KEY}`,
      formatAuthorization({ ...parts, nonce: "short" }),
      formatAuthorization({ ...parts, nonce: "has spaces in it, lots" }),
      formatAuthorization({ ...parts, credential: "a".repeat(32) }),
      formatAuthorization({ ...parts, signature: "b".repeat(63) }),
      formatAuthorization(parts).replace("Timestamp=1800000000", "Timestamp=-5"),
      `${formatAuthorization(parts)}, Extra=1`,
      formatAuthorization(parts).replace(", Signature=", ", Credential="),
    ]) {
      expect(parseAuthorization(bad)).toBeUndefined()
    }
  })

  test("the nonce cache rejects reuse, frees expired nonces, and budgets each key separately", () => {
    const cache = new NonceCache(2)
    const t = nowSeconds()
    expect(cache.use("k1", "n1", t, t)).toBe("ok")
    expect(cache.use("k1", "n1", t, t)).toBe("replayed")
    expect(cache.use("k1", "n2", t, t)).toBe("ok")
    expect(cache.use("k1", "n3", t, t)).toBe("full")
    // A busy key does not use up another key's budget, and nonces are per key.
    expect(cache.use("k2", "n1", t, t)).toBe("ok")
    // Once nonces leave the window they no longer hold space.
    const later = t + SIGNATURE_WINDOW_SECONDS + 1
    expect(cache.use("k1", "n3", later, later)).toBe("ok")
    expect(cache.use("k3", "n1", later, later)).toBe("ok")
    expect(cache.size).toBe(2)
  })
})

describe("server key vault", () => {
  test("seals secrets bound to their key id and server key", () => {
    const vault = Vault.ephemeral()
    const secret = newSecret()
    const sealed = vault.seal("tok_a", secret)
    expect(vault.open("tok_a", sealed)).toEqual(secret)
    expect(vault.open("tok_b", sealed)).toBeUndefined()
    expect(Vault.ephemeral().open("tok_a", sealed)).toBeUndefined()
    const flipped = `${sealed.slice(0, -2)}${sealed.endsWith("A") ? "B" : "A"}${sealed.slice(-1)}`
    expect(vault.open("tok_a", flipped)).toBeUndefined()
    expect(vault.open("tok_a", "garbage")).toBeUndefined()
  })

  test("the key file is created private, reused, and refused when others can read it", async () => {
    const dir = await tempDir("codeloops-vault-")
    const path = join(dir, "nested", "server.key")
    const first = await Vault.load(path)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const sealed = first.seal("tok_a", newSecret())
    expect((await Vault.load(path)).open("tok_a", sealed)).toBeDefined()
    await chmod(path, 0o644)
    await expect(Vault.load(path)).rejects.toThrow("readable by group or others")
    await chmod(path, 0o600)
    await writeFile(path, "short\n", { mode: 0o600 })
    await expect(Vault.load(path)).rejects.toThrow("not 32 bytes")
  })
})

describe("signed requests", () => {
  let server: TestServer
  let token: string
  let key: SigningKey

  beforeAll(async () => {
    server = await startServer()
    token = await addUser(server.services, "acme", "mat", "admin")
    key = keyOf(token)
  })

  afterAll(async () => {
    await server.stop()
  })

  test("a signed request authenticates without sending the API key", async () => {
    const response = await send(server, key, "/v1/me")
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ tenant: "acme", user: "mat", role: "admin", keyId: key.keyId })
    expect((response.body as Principal).keyId).toMatch(/^tok_/)
    expect(response.authorization).not.toContain(token.slice(-43))
  })

  test("unsigned and bearer requests are rejected", async () => {
    for (const authorization of ["", `Bearer ${token}`, `Basic ${btoa("mat:pw")}`]) {
      const response = await send(server, key, "/v1/me", { authorization })
      expect(response.status).toBe(401)
      expect(message(response.body)).toContain("Requests must be signed")
    }
    expect(message((await send(server, key, "/v1/me", { authorization: "" })).body)).toContain("missing")
  })

  test("the data directory holds no API key or raw secret", async () => {
    const principals = await readFile(join(server.dataDir, "system", "principals.ndjson"), "utf8")
    expect(principals).not.toContain(token)
    expect(principals).not.toContain(token.slice(-43))
    expect(principals).toContain(`"sealed":"v1.`)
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
    expect(message(response.body)).toContain("signed before the server started")
  })

  test("signatures bind the method, path, and query", async () => {
    const query = await send(server, key, "/v1/sessions?limit=1", { signedPath: "/v1/sessions?limit=2" })
    expect(query.status).toBe(401)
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

  test("signatures bind the key id", async () => {
    const other = keyOf((await server.services.directory.issueToken("acme", "mat", "other")).token)
    const parts = parseAuthorization(
      await signRequest(key, { method: "GET", url: `${server.url}/v1/me`, body: new Uint8Array() }),
    )
    if (parts === undefined) {
      throw new Error("unparseable signature")
    }
    const swapped = await send(server, key, "/v1/me", {
      authorization: formatAuthorization({ ...parts, credential: other.keyId }),
    })
    expect(swapped.status).toBe(401)
    expect(message(swapped.body)).toContain("signature does not match")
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

  test("malformed headers, unknown keys, and wrong secrets are rejected", async () => {
    const malformed = await send(server, key, "/v1/me", {
      authorization: "CodeLoops-HMAC-SHA256 Credential=abc, Nonce=x",
    })
    expect(malformed.status).toBe(401)
    expect(message(malformed.body)).toContain("malformed")

    const stranger = { keyId: "tok_000000000000000000000000", secret: newSecret() }
    const unknown = await send(server, stranger, "/v1/me")
    expect(unknown.status).toBe(401)
    expect(message(unknown.body)).toContain("unknown or revoked")

    const wrong = await send(server, { keyId: key.keyId, secret: newSecret() }, "/v1/me")
    expect(wrong.status).toBe(401)
    expect(message(wrong.body)).toContain("signature does not match")
  })

  test("revoked keys cannot sign", async () => {
    const issued = await server.services.directory.issueToken("acme", "mat", "temp")
    const temp = keyOf(issued.token)
    expect((await send(server, temp, "/v1/me")).status).toBe(200)
    await server.services.directory.revokeToken(issued.keyId)
    const revoked = await send(server, temp, "/v1/me")
    expect(revoked.status).toBe(401)
    expect(message(revoked.body)).toContain("unknown or revoked")
  })

  test("keys only open with the server key that sealed them", async () => {
    const elsewhere = new Directory(new Layout(server.dataDir), Vault.ephemeral())
    expect(await elsewhere.signingKey(key.keyId)).toBeUndefined()
    expect((await server.services.directory.signingKey(key.keyId))?.principal.user).toBe("mat")
  })

  test("keys issued before request signing are not keys anymore", async () => {
    await appendFile(
      join(server.dataDir, "system", "principals.ndjson"),
      `${JSON.stringify({ op: "token.issued", at: new Date().toISOString(), tenant: "acme", user: "mat", tokenId: "tok_legacy00000000000000000", hash: "0".repeat(64) })}\n`,
    )
    expect(await server.services.directory.signingKey("tok_legacy00000000000000000")).toBeUndefined()
    const keys = await send(server, key, "/v1/keys")
    expect(keys.status).toBe(200)
    expect(JSON.stringify(keys.body)).not.toContain("tok_legacy")
  })

  test("signup and login stay public and return signing keys", async () => {
    await server.services.directory.setPassword("acme", "mat", "correct horse")
    const login = await server.call("POST", "/v1/login", {
      body: { tenant: "acme", user: "mat", password: "correct horse", agent: "codex" },
    })
    expect(login.status).toBe(200)
    const issued = (login.body as { token: string }).token
    expect((await send(server, keyOf(issued), "/v1/me")).body).toMatchObject({ agent: "codex" })
  })

  test("the client signs every request with a fresh nonce and never sends the key", async () => {
    const headers: string[] = []
    const spy: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        headers.push(new Request(input, init).headers.get("authorization") ?? "")
        return fetch(input, init)
      },
      { preconnect: fetch.preconnect },
    )
    const client = createCodeLoopsClient({ baseUrl: server.url, token, fetch: spy })
    const session = await client.create({ title: "client", agent: "claude" })
    await client.append(session.id, { agent: "claude", entries: [{ content: "hi" }] })
    expect((await client.me()).user).toBe("mat")
    expect(headers).toHaveLength(3)
    expect(headers.every((h) => h.startsWith("CodeLoops-HMAC-SHA256 Credential=tok_"))).toBe(true)
    expect(headers.some((h) => h.includes(token.slice(-43)))).toBe(false)
    expect(new Set(headers.map((h) => parseAuthorization(h)?.nonce)).size).toBe(3)
  })

  test("the client refuses keys that are not CodeLoops API keys", () => {
    expect(() =>
      createCodeLoopsClient({ baseUrl: server.url, token: "cl_oldBearerKeyFromBeforeSigning00000" }),
    ).toThrow(CodeLoopsError)
  })

  test("the CLI signs its requests, and codeloops sign works with raw HTTP", async () => {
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

    const body = JSON.stringify({ agent: "claude", query: "signed cli" })
    const header = await runCli(["sign", "post", "/v1/pickup", "--file", "-"], env, body)
    expect(header.code).toBe(0)
    const authorization = header.stdout.trim()
    expect(authorization).toStartWith(`CodeLoops-HMAC-SHA256 Credential=${key.keyId}, `)
    const pickup = await fetch(`${server.url}/v1/pickup`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body,
    })
    expect(pickup.status).toBe(200)

    const legacy = await runCli(["find", "signed"], {
      ...env,
      CODELOOPS_TOKEN: "cl_oldBearerKeyFromBeforeSigning00000",
    })
    expect(legacy.code).toBe(1)
    expect(legacy.stderr).toContain("keys issued before request signing must be replaced")
  })

  test("scripts/sign-request.sh signs with openssl alone", async () => {
    const script = join(import.meta.dir, "..", "..", "..", "scripts", "sign-request.sh")
    const sign = async (...args: string[]) => {
      const proc = Bun.spawn(["bash", script, ...args], {
        env: { PATH: process.env.PATH ?? "", CODELOOPS_TOKEN: token },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      expect(code).toBe(0)
      return out.trim()
    }
    const me = await fetch(`${server.url}/v1/me`, { headers: { authorization: await sign("GET", "/v1/me") } })
    expect(me.status).toBe(200)
    const list = await fetch(`${server.url}/v1/sessions?limit=1`, {
      headers: { authorization: await sign("get", "/v1/sessions?limit=1") },
    })
    expect(list.status).toBe(200)
    const body = JSON.stringify({ title: "from openssl", agent: "shell" })
    const created = await fetch(`${server.url}/v1/sessions`, {
      method: "POST",
      headers: { authorization: await sign("POST", "/v1/sessions", body), "content-type": "application/json" },
      body,
    })
    expect(created.status).toBe(201)
  })
})

const VECTOR_KEY = "cl_000000000000000000000000_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
const VECTOR_SIGNATURE = "c25744c6e8cef18a1e7636b2f805455e65317b1855c91683873112f78482973e"
