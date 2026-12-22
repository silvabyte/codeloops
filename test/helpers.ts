import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fetchHandler, type Logger, makeServices, type Services } from "@codeloops/server"

export const ROOT = join(import.meta.dir, "..")
export const CLI = join(ROOT, "packages", "cli", "src", "main.ts")

export const tempDir = (prefix = "codeloops-test-") => mkdtemp(join(tmpdir(), prefix))

export interface TestServer {
  readonly url: string
  readonly dataDir: string
  readonly services: Services
  /** Raw HTTP call with an optional bearer token. Returns status and parsed body. */
  readonly call: (
    method: string,
    path: string,
    options?: { token?: string; body?: unknown },
  ) => Promise<{ status: number; body: unknown; text: string; type: string | null }>
  readonly stop: () => Promise<void>
}

/** A real HTTP server on a random port with an isolated data directory. */
export const startServer = async (
  options: { readonly signup?: "open" | "invite"; readonly auth?: "any" | "signed"; readonly logger?: Logger } = {},
): Promise<TestServer> => {
  const dataDir = await tempDir()
  const services = makeServices(dataDir, options)
  const { handler, dispose } = fetchHandler(services)
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler(request) })
  const url = `http://127.0.0.1:${server.port}`
  const call: TestServer["call"] = async (method, path, options = {}) => {
    const headers: Record<string, string> = {}
    if (options.token !== undefined) {
      headers.authorization = `Bearer ${options.token}`
    }
    if (options.body !== undefined) {
      headers["content-type"] = "application/json"
    }
    const response = await fetch(`${url}${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
    const text = await response.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {
      // Non-JSON bodies (NDJSON exports, empty 404s) stay as text.
    }
    return { status: response.status, body, text, type: response.headers.get("content-type") }
  }
  return {
    url,
    dataDir,
    services,
    call,
    stop: async () => {
      server.stop(true)
      await dispose()
      await rm(dataDir, { recursive: true, force: true })
    },
  }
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
