import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseApiKey, signRequest } from "@codeloops/api/signing"
import { fetchHandler, type LimitOverrides, type Logger, makeServices, type Services, Vault } from "@codeloops/server"

export const ROOT = join(import.meta.dir, "..")
export const CLI = join(ROOT, "packages", "cli", "src", "main.ts")

export const tempDir = (prefix = "codeloops-test-") => mkdtemp(join(tmpdir(), prefix))

export interface TestServer {
  readonly url: string
  readonly dataDir: string
  /** The server key, for `codeloops admin --server-key` against this server's data. */
  readonly serverKeyFile: string
  readonly services: Services
  /** Raw HTTP call, signed when given an API key. Returns status and parsed body. */
  readonly call: (
    method: string,
    path: string,
    options?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<{ status: number; body: unknown; text: string; type: string | null; headers: Headers }>
  readonly stop: () => Promise<void>
}

/**
 * A real HTTP server on a random port with an isolated data directory. Test
 * requests come from loopback, which rate limits exempt unless they carry a
 * forwarding header such as cf-connecting-ip.
 */
export const startServer = async (
  options: {
    readonly signup?: "open" | "invite"
    readonly logger?: Logger
    readonly rateLimit?: LimitOverrides | false
  } = {},
): Promise<TestServer> => {
  const dataDir = await tempDir()
  const keyDir = await tempDir("codeloops-key-")
  const serverKeyFile = join(keyDir, "server.key")
  const services = makeServices(dataDir, { vault: await Vault.load(serverKeyFile), ...options })
  const { handler, dispose } = fetchHandler(services)
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, bun) => handler(request, bun.requestIP(request)?.address),
  })
  const url = `http://127.0.0.1:${server.port}`
  const call: TestServer["call"] = async (method, path, options = {}) => {
    const headers: Record<string, string> = { ...options.headers }
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    if (options.token !== undefined) {
      headers.authorization = await signed(options.token, method, `${url}${path}`, payload)
    }
    if (payload !== undefined) {
      headers["content-type"] = "application/json"
    }
    const response = await fetch(`${url}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    })
    const text = await response.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {
      // Non-JSON bodies (NDJSON exports, empty 404s) stay as text.
    }
    return {
      status: response.status,
      body,
      text,
      type: response.headers.get("content-type"),
      headers: response.headers,
    }
  }
  return {
    url,
    dataDir,
    serverKeyFile,
    services,
    call,
    stop: async () => {
      server.stop(true)
      await dispose()
      await rm(dataDir, { recursive: true, force: true })
      await rm(keyDir, { recursive: true, force: true })
    },
  }
}

/** The Authorization header for one request signed with apiKey. */
export const signed = (apiKey: string, method: string, url: string, body = ""): Promise<string> => {
  const key = parseApiKey(apiKey)
  if (key === undefined) {
    throw new Error("not a CodeLoops API key")
  }
  return signRequest(key, { method, url, body: new TextEncoder().encode(body) })
}

/** Create a tenant (if needed) and a user, returning the user's API key. */
export const addUser = async (
  services: Services,
  tenant: string,
  user: string,
  role: "admin" | "member" = "member",
): Promise<string> => {
  if (!(await services.directory.hasTenant(tenant))) {
    await services.directory.createTenant(tenant)
  }
  return (await services.directory.createUser(tenant, user, role)).token
}

export interface CliResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run the real CLI in a child process with an isolated HOME and config, so
 * no developer configuration or archive is read or written.
 */
export const runCli = async (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  stdin?: string,
): Promise<CliResult> => {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}
