import { parseArgs } from "node:util"
import { type CodeLoopsClient, createCodeLoopsClient } from "@codeloops/client"
import { fingerprint } from "@codeloops/server"

import { configPath, type Env, type ResolvedClient, resolveClient } from "./config.ts"
import type { Tracer } from "./trace.ts"

export interface Io {
  readonly env: Env
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  readonly stdin: () => Promise<string>
}

export class UsageError extends Error {}

export const options = {
  agent: { type: "string" },
  url: { type: "string" },
  token: { type: "string" },
  json: { type: "boolean" },
  data: { type: "string" },
  tenant: { type: "string" },
  user: { type: "string" },
  host: { type: "string" },
  port: { type: "string" },
  title: { type: "string" },
  project: { type: "string" },
  summary: { type: "string" },
  tag: { type: "string", multiple: true },
  shared: { type: "boolean" },
  private: { type: "boolean" },
  file: { type: "string" },
  note: { type: "string" },
  to: { type: "string" },
  role: { type: "string" },
  kind: { type: "string" },
  from: { type: "string" },
  all: { type: "boolean" },
  max: { type: "string" },
  after: { type: "string" },
  limit: { type: "string" },
  scope: { type: "string" },
  session: { type: "string", multiple: true },
  slurp: { type: "boolean" },
  archive: { type: "boolean" },
  reopen: { type: "boolean" },
  admin: { type: "boolean" },
  password: { type: "string" },
  invite: { type: "string" },
  for: { type: "string" },
  ttl: { type: "string" },
  signup: { type: "string" },
  auth: { type: "string" },
  debug: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

export type Flags = ReturnType<typeof parse>["values"]

export const parse = (argv: ReadonlyArray<string>) =>
  parseArgs({ args: [...argv], options, allowPositionals: true, strict: true })

export const int = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) {
    return undefined
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new UsageError(`--${name} must be a non-negative integer`)
  }
  return parsed
}

export const need = <T>(value: T | undefined, message: string): T => {
  if (value === undefined || value === "") {
    throw new UsageError(message)
  }
  return value
}

export interface Context {
  readonly io: Io
  readonly flags: Flags
  readonly args: string[]
  /** This run's trace: request ids, debug output, and the CLI log file. */
  readonly trace: Tracer
}

/**
 * A client whose HTTP calls are traced. Requests are signed with the API key;
 * CODELOOPS_CLIENT_AUTH=bearer sends it as a bearer token instead, for servers
 * older than request signing.
 */
export const clientFor = (ctx: Pick<Context, "trace" | "io">, url: string, token?: string): CodeLoopsClient =>
  createCodeLoopsClient({
    baseUrl: url,
    fetch: ctx.trace.fetch,
    auth: ctx.io.env.CODELOOPS_CLIENT_AUTH === "bearer" ? "bearer" : "signed",
    ...(token === undefined ? {} : { token }),
  })

/** Resolve the connection and record how it was resolved (never the key). */
export const resolveTraced = async ({ io, flags, trace }: Context): Promise<ResolvedClient> => {
  const resolved = await resolveClient(io.env, flags)
  trace.note("config", {
    config: configPath(io.env),
    url: resolved.url,
    tenant: resolved.profile?.tenant,
    user: resolved.profile?.user,
    agent: resolved.agent,
    keySource: resolved.keySource,
    keyfp: resolved.token === undefined ? undefined : fingerprint(resolved.token),
  })
  return resolved
}

export const print = (io: Io, value: unknown) => io.out(`${JSON.stringify(value, null, 2)}\n`)

/** A client for the selected connection, plus the acting agent. */
export const connect = async (ctx: Context) => {
  const resolved = await resolveTraced(ctx)
  const client = clientFor(ctx, resolved.url, resolved.token)
  /** The acting agent: --agent, CODELOOPS_AGENT, config, then the token's agent label. */
  const agent = async (): Promise<string> => {
    if (resolved.agent !== undefined) {
      return resolved.agent
    }
    const me = await client.me()
    return need(me.agent, "say which agent you are: --agent NAME or CODELOOPS_AGENT")
  }
  return { client, agent, url: resolved.url }
}
