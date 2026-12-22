import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { type CodeLoopsClient, CodeLoopsError, createCodeLoopsClient, type Session } from "@codeloops/client"
import { Directory, Layout, serve } from "@codeloops/server"
import * as Effect from "effect/Effect"

import { configPath, DEFAULT_URL, defaultDataDir, type Env, resolveClient, writeConfig } from "./config.ts"
import { parseTranscript } from "./transcript.ts"

export interface Io {
  readonly env: Env
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  readonly stdin: () => Promise<string>
}

export class UsageError extends Error {}

const SESSION_ID = /^ses_[0-9a-z]{16,40}$/

const HELP = `codeloops: the session layer for your AI agents

Save a session in one agent, pick it up in another.

Server
  codeloops init [--tenant T] [--user U] [--url URL] [--data DIR]   create a tenant + admin and save a token
  codeloops serve [--host H] [--port P] [--data DIR]                run the REST server (docs at /docs)

Sessions (REST client)
  codeloops save --title T [--project P] [--summary S] [--tag X]... [--shared]
                 [--file F|-] [--note N] [--to AGENT]               create a session, import a transcript, hand off
  codeloops append ID [TEXT...] [--role R] [--kind K] [--file F|-]  append entries
  codeloops handoff ID --note N [--to AGENT]                        leave a note for the next agent
  codeloops find [QUERY...] [--project P] [--from AGENT] [--tag X] [--all] [--json]
  codeloops pickup ID|QUERY... [--project P] [--from AGENT] [--max N] [--json]
  codeloops show ID [--json]          codeloops export ID          (raw NDJSON)
  codeloops entries ID [--after N] [--limit N]
  codeloops update ID [--title T] [--summary S] [--tag X]... [--shared|--private] [--archive|--reopen]
  codeloops query FILTER [--scope sessions|entries|registry] [--session ID]... [--slurp]
  codeloops whoami | login --url URL --token TOKEN [--agent A] | prompt

Users
  codeloops users list | users add USER [--admin] [--agent A]        (tenant admins, over REST)
  codeloops admin tenants | admin tenant add T | admin user add T U [--admin] [--agent A]
  codeloops admin token issue T U [--agent A] | admin token revoke TOKEN_ID     (local, --data DIR)

Common flags: --agent NAME (or CODELOOPS_AGENT), --url, --token, --json.
Config: ${"$"}CODELOOPS_CONFIG or ~/.config/codeloops/config.json. Data: ${"$"}CODELOOPS_DATA or ~/.local/share/codeloops.
`

const PROMPT = `## CodeLoops (shared session history across agents)

Use the \`codeloops\` CLI to save and resume work across agents (Claude, Codex, Cursor, Grok, ...).
Set your agent name with --agent or CODELOOPS_AGENT.

- Find earlier work: \`codeloops find "<topic>" [--from claude] [--project xyz]\`
- Pick a session up with full context: \`codeloops pickup "<topic or session id>" --agent <you>\`
  Read the printed briefing, then continue the work.
- Record progress: \`codeloops append <id> --agent <you> --role assistant "<what you did>"\`
- Before stopping, hand off: \`codeloops handoff <id> --agent <you> --to <next agent> --note "<state, next steps>"\`
- Save a brand new session: \`codeloops save --agent <you> --title "<title>" --project <p> --note "<handoff note>"\`
- Ad hoc questions: \`codeloops query '<jq filter>' --scope entries\`
`

const options = {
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
  help: { type: "boolean", short: "h" },
} as const

type Flags = ReturnType<typeof parse>["values"]

const parse = (argv: ReadonlyArray<string>) =>
  parseArgs({ args: [...argv], options, allowPositionals: true, strict: true })

const int = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) {
    return undefined
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new UsageError(`--${name} must be a non-negative integer`)
  }
  return parsed
}

const need = <T>(value: T | undefined, message: string): T => {
  if (value === undefined || value === "") {
    throw new UsageError(message)
  }
  return value
}

const line = (session: Session): string => {
  const project = session.project === undefined ? "" : ` [${session.project}]`
  const handoff =
    session.handoff === undefined ? "" : `  handoff: ${session.handoff.from}->${session.handoff.to ?? "any"}`
  return `${session.id}  ${session.updatedAt.slice(0, 16).replace("T", " ")}  ${session.agents.join(",")}${project}  ${session.title}  (${session.entryCount} entries)${handoff}`
}

interface Context {
  readonly io: Io
  readonly flags: Flags
  readonly args: string[]
}

const connect = async ({ io, flags }: Context) => {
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
  return { client, agent }
}

/** Entries from a transcript file, or from stdin when file is "-". */
const loadEntries = async (io: Io, file: string) =>
  file === "-" ? parseTranscript(await io.stdin(), "stdin") : parseTranscript(await readFile(file, "utf8"), file)

const print = (io: Io, value: unknown) => io.out(`${JSON.stringify(value, null, 2)}\n`)

const sessionCommands: Record<string, (ctx: Context) => Promise<void>> = {
  async whoami(ctx) {
    const { client } = await connect(ctx)
    print(ctx.io, await client.me())
  },

  async save(ctx) {
    const { io, flags } = ctx
    const { client, agent } = await connect(ctx)
    const name = await agent()
    const entries = flags.file === undefined ? [] : await loadEntries(io, flags.file)
    const session = await client.create({
      title: need(flags.title, "save needs --title"),
      agent: name,
      ...(flags.project === undefined ? {} : { project: flags.project }),
      ...(flags.summary === undefined ? {} : { summary: flags.summary }),
      ...(flags.tag === undefined ? {} : { tags: flags.tag }),
      ...(flags.shared ? { visibility: "tenant" as const } : {}),
      ...(entries.length === 0 ? {} : { entries }),
    })
    const final =
      flags.note === undefined
        ? session
        : await client.handoff(session.id, {
            agent: name,
            note: flags.note,
            ...(flags.to === undefined ? {} : { to: flags.to }),
          })
    if (flags.json) {
      print(io, final)
    } else {
      io.out(`${final.id}\n`)
      io.err(
        `saved "${final.title}" with ${final.entryCount} entries. Pick it up elsewhere with: codeloops pickup ${final.id}\n`,
      )
    }
  },

  async append(ctx) {
    const { io, flags, args } = ctx
    const id = need(args[0], "append needs a session id")
    const { client, agent } = await connect(ctx)
    const entries =
      flags.file !== undefined
        ? await loadEntries(io, flags.file)
        : [
            {
              content: need(args.slice(1).join(" "), "append needs text, --file F, or --file - for stdin"),
              ...(flags.role === undefined ? {} : { role: flags.role as "user" }),
              ...(flags.kind === undefined ? {} : { kind: flags.kind as "note" }),
            },
          ]
    const result = await client.append(id, { agent: await agent(), entries })
    if (flags.json) {
      print(io, result)
    } else {
      io.err(`appended ${result.entries.length} entries to ${id} (now ${result.session.entryCount})\n`)
    }
  },

  async handoff(ctx) {
    const { io, flags, args } = ctx
    const id = need(args[0], "handoff needs a session id")
    const { client, agent } = await connect(ctx)
    const session = await client.handoff(id, {
      agent: await agent(),
      note: need(flags.note ?? (args.length > 1 ? args.slice(1).join(" ") : undefined), "handoff needs --note"),
      ...(flags.to === undefined ? {} : { to: flags.to }),
    })
    if (flags.json) {
      print(io, session)
    } else {
      io.err(`handoff recorded on ${id}. Next agent: codeloops pickup ${id}\n`)
    }
  },

  async find(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    const { sessions } = await client.list({
      ...(args.length > 0 ? { q: args.join(" ") } : {}),
      ...(flags.project === undefined ? {} : { project: flags.project }),
      ...(flags.from === undefined ? {} : { agent: flags.from }),
      ...(flags.tag?.[0] === undefined ? {} : { tag: flags.tag[0] }),
      ...(flags.all ? { status: "all" as const } : {}),
      ...(flags.limit === undefined ? {} : { limit: int(flags.limit, "limit") }),
    })
    if (flags.json) {
      print(io, sessions)
      return
    }
    if (sessions.length === 0) {
      io.err("no matching sessions\n")
    }
    for (const session of sessions) {
      io.out(`${line(session)}\n`)
    }
  },

  async pickup(ctx) {
    const { io, flags, args } = ctx
    const { client, agent } = await connect(ctx)
    const max = int(flags.max, "max")
    const common = { agent: await agent(), ...(max === undefined ? {} : { maxEntries: max }) }
    const [first] = args
    const pickup =
      first !== undefined && args.length === 1 && SESSION_ID.test(first)
        ? await client.pickup(first, common)
        : await client.findAndPickup({
            ...common,
            ...(args.length > 0 ? { query: args.join(" ") } : {}),
            ...(flags.project === undefined ? {} : { project: flags.project }),
            ...(flags.from === undefined ? {} : { from: flags.from }),
          })
    if (flags.json) {
      print(io, pickup)
      return
    }
    io.out(pickup.context)
    if (pickup.candidates.length > 0) {
      io.err(`\nOther matches (pick up by id):\n${pickup.candidates.map((s) => `  ${line(s)}`).join("\n")}\n`)
    }
  },

  async show(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    const session = await client.get(need(args[0], "show needs a session id"))
    if (flags.json) {
      print(io, session)
    } else {
      io.out(`${line(session)}\n`)
      if (session.summary !== undefined) {
        io.out(`\n${session.summary}\n`)
      }
      if (session.handoff !== undefined) {
        io.out(`\nhandoff from ${session.handoff.from}: ${session.handoff.note}\n`)
      }
    }
  },

  async export(ctx) {
    const { client } = await connect(ctx)
    ctx.io.out(await client.ndjson(need(ctx.args[0], "export needs a session id")))
  },

  async entries(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    const after = int(flags.after, "after")
    const limit = int(flags.limit, "limit")
    const page = await client.entries(need(args[0], "entries needs a session id"), {
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    })
    for (const entry of page.entries) {
      io.out(`${JSON.stringify(entry)}\n`)
    }
    if (page.next !== undefined) {
      io.err(`more entries: --after ${page.next}\n`)
    }
  },

  async update(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    const visibility = flags.shared ? "tenant" : flags.private ? "private" : undefined
    const status = flags.archive ? "archived" : flags.reopen ? "open" : undefined
    const session = await client.update(need(args[0], "update needs a session id"), {
      ...(flags.title === undefined ? {} : { title: flags.title }),
      ...(flags.project === undefined ? {} : { project: flags.project }),
      ...(flags.summary === undefined ? {} : { summary: flags.summary }),
      ...(flags.tag === undefined ? {} : { tags: flags.tag }),
      ...(visibility === undefined ? {} : { visibility }),
      ...(status === undefined ? {} : { status }),
    })
    print(io, session)
  },

  async query(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    const scope = flags.scope ?? "sessions"
    if (scope !== "sessions" && scope !== "entries" && scope !== "registry") {
      throw new UsageError("--scope must be sessions, entries, or registry")
    }
    const { results } = await client.query({
      filter: need(args.join(" "), "query needs a jq filter"),
      scope,
      ...(flags.session === undefined ? {} : { sessions: flags.session }),
      ...(flags.slurp ? { slurp: true } : {}),
    })
    for (const result of results) {
      io.out(`${JSON.stringify(result)}\n`)
    }
  },

  async users(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    if (args[0] === "add") {
      print(
        io,
        await client.createUser({
          user: need(args[1], "users add needs a user name"),
          role: flags.admin ? "admin" : "member",
          ...(flags.agent === undefined ? {} : { agent: flags.agent }),
        }),
      )
      return
    }
    print(io, (await client.listUsers()).users)
  },

  async login({ io, flags }) {
    const path = await writeConfig(io.env, {
      url: flags.url ?? DEFAULT_URL,
      token: need(flags.token, "login needs --token"),
      ...(flags.agent === undefined ? {} : { agent: flags.agent }),
    })
    io.err(`saved ${path}\n`)
  },

  async prompt({ io }) {
    io.out(PROMPT)
  },
}

const directory = (io: Io, flags: Flags) => new Directory(new Layout(flags.data ?? defaultDataDir(io.env)))

const adminCommands = async ({ io, flags, args }: Context): Promise<void> => {
  const dir = directory(io, flags)
  const [noun, verb, a, b] = args
  const role = flags.admin ? "admin" : "member"
  if (noun === "tenants") {
    io.out(`${(await dir.listTenants()).join("\n")}\n`)
  } else if (noun === "tenant" && verb === "add") {
    await dir.createTenant(need(a, "admin tenant add needs a tenant"))
    io.err(`created tenant ${a}\n`)
  } else if (noun === "user" && verb === "add") {
    print(io, await dir.createUser(need(a, "tenant required"), need(b, "user required"), role, flags.agent))
  } else if (noun === "token" && verb === "issue") {
    print(io, await dir.issueToken(need(a, "tenant required"), need(b, "user required"), flags.agent))
  } else if (noun === "token" && verb === "revoke") {
    await dir.revokeToken(need(a, "token id required"))
    io.err(`revoked ${a}\n`)
  } else {
    throw new UsageError("admin: tenants | tenant add T | user add T U | token issue T U | token revoke ID")
  }
}

/** First run: one tenant, one admin user, token saved to the client config. */
const init = async ({ io, flags }: Context): Promise<void> => {
  const data = flags.data ?? defaultDataDir(io.env)
  const dir = new Directory(new Layout(data))
  const tenant = flags.tenant ?? "personal"
  const user = flags.user ?? (io.env.USER ?? "me").toLowerCase().replace(/[^a-z0-9._-]/g, "-")
  if (!(await dir.hasTenant(tenant))) {
    await dir.createTenant(tenant)
  }
  const exists = (await dir.listUsers(tenant)).some((u) => u.user === user)
  const issued = exists
    ? await dir.issueToken(tenant, user, flags.agent)
    : await dir.createUser(tenant, user, "admin", flags.agent)
  const url = flags.url ?? `http://127.0.0.1:${flags.port ?? "4777"}`
  const path = await writeConfig(io.env, { url, token: issued.token })
  io.err(
    `data:   ${data}\ntenant: ${tenant}\nuser:   ${user} (${issued.role})\nconfig: ${path}\n\nNext: codeloops serve${flags.data === undefined ? "" : ` --data ${flags.data}`}\n`,
  )
  if (flags.json) {
    print(io, { tenant, user, role: issued.role, token: issued.token, url, config: path, data })
  }
}

const serveCommand = async ({ io, flags }: Context): Promise<void> => {
  const port = int(flags.port ?? io.env.PORT ?? "4777", "port") ?? 4777
  await Effect.runPromise(
    serve({ dataDir: flags.data ?? defaultDataDir(io.env), hostname: flags.host ?? "127.0.0.1", port }),
  )
}

/** Run the CLI. Returns the process exit code. */
export const run = async (argv: ReadonlyArray<string>, io: Io): Promise<number> => {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${HELP}`)
    return 2
  }
  const [command, ...args] = parsed.positionals
  if (command === undefined || parsed.values.help || command === "help") {
    io.out(HELP)
    return 0
  }
  const ctx: Context = { io, flags: parsed.values, args }
  const handler =
    command === "init"
      ? init
      : command === "serve"
        ? serveCommand
        : command === "admin"
          ? adminCommands
          : sessionCommands[command]
  if (handler === undefined) {
    io.err(`unknown command: ${command}\n\n${HELP}`)
    return 2
  }
  try {
    await handler(ctx)
    return 0
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`codeloops ${command}: ${error.message}\n`)
      return 2
    }
    if (error instanceof CodeLoopsError) {
      io.err(`codeloops ${command}: ${error.message}\n`)
      if (error.status === 401) {
        io.err(`check your token (codeloops login, or codeloops init). Config: ${configPath(io.env)}\n`)
      }
      return 1
    }
    if (error instanceof TypeError && /fetch|connect/i.test(error.message)) {
      io.err(`codeloops ${command}: cannot reach the server (${error.message}). Is codeloops serve running?\n`)
      return 1
    }
    io.err(`codeloops ${command}: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

export type { CodeLoopsClient }
