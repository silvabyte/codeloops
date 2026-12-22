import { parseArgs } from "node:util"
import { createCodeLoopsClient } from "@codeloops/client"

import { type Env, resolveClient } from "./config.ts"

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
}

export const print = (io: Io, value: unknown) => io.out(`${JSON.stringify(value, null, 2)}\n`)

/** A client for the selected connection, plus the acting agent. */
export const connect = async ({ io, flags }: Context) => {
  const resolved = await resolveClient(io.env, flags)
  const client = createCodeLoopsClient({
    baseUrl: resolved.url,
    ...(resolved.token === undefined ? {} : { token: resolved.token }),
  })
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
