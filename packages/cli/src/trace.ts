/**
 * Client-side tracing. Each CLI run gets a trace id (cli-xxxxxxxxxx). Every
 * HTTP call it makes carries x-request-id <trace>.<n>, which the server logs
 * on its line for that request, so one grep finds both sides.
 *
 * - Debug: --debug or CODELOOPS_DEBUG=1 prints each step to stderr.
 * - Log file: one JSON line per HTTP call and per command, appended to
 *   $CODELOOPS_LOG_FILE or $XDG_STATE_HOME/codeloops/cli.log
 *   (~/.local/state/codeloops/cli.log). CODELOOPS_LOG_FILE=off disables it.
 *
 * Fields go through the server's redact(); flag values are logged only for
 * flags known to be safe, never passwords, keys, or invite codes.
 */
import { randomBytes } from "node:crypto"
import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { VERSION } from "@codeloops/api"
import { type Fields, REQUEST_ID_HEADER, redact } from "@codeloops/server"

import type { Env } from "./config.ts"

const ROTATE_BYTES = 5 * 1024 * 1024
/** Flags whose values are safe and useful to log. Everything else logs as set. */
const SAFE_FLAGS = new Set(["agent", "url", "tenant", "user", "project", "from", "to", "scope", "role", "kind", "for"])

export const USER_AGENT = `codeloops-cli/${VERSION}`

/** $CODELOOPS_LOG_FILE, else $XDG_STATE_HOME/codeloops/cli.log. undefined when turned off. */
export const cliLogPath = (env: Env): string | undefined => {
  const explicit = env.CODELOOPS_LOG_FILE
  if (explicit === "off" || explicit === "0" || explicit === "false") {
    return undefined
  }
  if (explicit !== undefined && explicit !== "") {
    return explicit
  }
  const state = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local", "state")
  return join(state, "codeloops", "cli.log")
}

const isOn = (value: string | undefined) => value !== undefined && value !== "" && value !== "0" && value !== "false"

const kv = (fields: Fields): string =>
  Object.entries(redact(fields))
    .map(([key, value]) => {
      if (typeof value !== "string") {
        return `${key}=${JSON.stringify(value)}`
      }
      return `${key}=${/[\s"=]/.test(value) || value === "" ? JSON.stringify(value) : value}`
    })
    .join(" ")

/** Flag names, with values only for flags in SAFE_FLAGS. */
export const safeFlags = (flags: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(flags)) {
    if (value !== undefined) {
      out[key] = SAFE_FLAGS.has(key) || typeof value === "boolean" ? value : "[set]"
    }
  }
  return out
}

export interface Tracer {
  readonly id: string
  readonly debugging: boolean
  readonly logFile: string | undefined
  /** fetch that adds x-request-id and user-agent and records the call. */
  readonly fetch: typeof fetch
  /** Record an event: always to the log file, and to stderr when debugging. */
  readonly note: (event: string, fields?: Fields) => void
  /** Record the command's outcome and flush the log file. Never throws. */
  readonly finish: (fields: Fields) => Promise<void>
}

export const createTracer = (options: {
  readonly env: Env
  readonly command: string
  readonly debug: boolean
  readonly err: (text: string) => void
}): Tracer => {
  const id = `cli-${randomBytes(5).toString("hex")}`
  const debugging = options.debug || isOn(options.env.CODELOOPS_DEBUG)
  const logFile = cliLogPath(options.env)
  const started = performance.now()
  const lines: string[] = []
  let seq = 0

  const note = (event: string, fields: Fields = {}) => {
    lines.push(
      JSON.stringify({ ts: new Date().toISOString(), trace: id, cmd: options.command, event, ...redact(fields) }),
    )
    if (debugging) {
      options.err(`codeloops[debug] ${event} ${kv({ trace: id, ...fields })}\n`)
    }
  }

  const tracedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    seq += 1
    const req = `${id}.${seq}`
    request.headers.set(REQUEST_ID_HEADER, req)
    request.headers.set("user-agent", `${USER_AGENT} (${options.command})`)
    const url = new URL(request.url)
    const target = `${url.origin}${url.pathname}`
    const at = performance.now()
    if (debugging) {
      options.err(`codeloops[debug] http.send ${kv({ req, method: request.method, url: target })}\n`)
    }
    try {
      const response = await fetch(request)
      note("http", {
        req,
        method: request.method,
        url: target,
        status: response.status,
        ms: Math.round(performance.now() - at),
        ...(response.headers.get(REQUEST_ID_HEADER) === req
          ? {}
          : { serverReq: response.headers.get(REQUEST_ID_HEADER) }),
      })
      return response
    } catch (error) {
      note("http", {
        req,
        method: request.method,
        url: target,
        ms: Math.round(performance.now() - at),
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  const finish = async (fields: Fields) => {
    note("command", { version: VERSION, ms: Math.round(performance.now() - started), ...fields })
    if (logFile === undefined) {
      return
    }
    try {
      await mkdir(dirname(logFile), { recursive: true, mode: 0o700 })
      const size = await stat(logFile).then(
        (s) => s.size,
        () => 0,
      )
      if (size > ROTATE_BYTES) {
        await rename(logFile, `${logFile}.1`)
      }
      await appendFile(logFile, `${lines.join("\n")}\n`, { mode: 0o600 })
      await chmod(logFile, 0o600)
    } catch (error) {
      // Logging must never fail a command; say so only when asked for details.
      if (debugging) {
        options.err(`codeloops[debug] could not write ${logFile}: ${(error as Error).message}\n`)
      }
    }
  }

  return { id, debugging, logFile, fetch: tracedFetch as typeof fetch, note, finish }
}
