import { readFile } from "node:fs/promises"
import { VERSION } from "@codeloops/api"
import { signRequest } from "@codeloops/api/signing"
import { CodeLoopsError, type Session, signingKeyFor } from "@codeloops/client"
import { Directory, fingerprint, Layout, loggerFromEnv, serve, Vault } from "@codeloops/server"

import { accountCommands, invitePrompt } from "./account.ts"
import {
  type Context,
  clientFor,
  connect,
  type Flags,
  type Io,
  int,
  need,
  parse,
  print,
  resolveTraced,
  UsageError,
} from "./cli-kit.ts"
import { configPath, defaultDataDir, defaultServerKeyFile, NotConnected, readConfig, saveProfile } from "./config.ts"
import { createTracer, safeFlags } from "./trace.ts"
import { parseTranscript } from "./transcript.ts"

const SESSION_ID = /^ses_[0-9a-z]{16,40}$/

const HELP = `codeloops: the session layer for your AI agents

Save a session in one agent, pick it up in another.

Connect (agents start here)
  codeloops connect --tenant T --user U --agent A [--url URL] [--invite CODE] [--password P]
                    join tenant T as user U: reuses your saved login, else logs in or signs up,
                    then issues this agent its own API key and prints agent instructions
  codeloops signup --tenant T --user U [--password P] [--invite CODE] [--url URL]
  codeloops login --tenant T --user U --password P [--url URL] | login --token KEY [--url URL]
  codeloops use T | whoami | logout [--tenant T] | passwd --password P | prompt
  codeloops keys [list] | keys create [--agent A] | keys revoke KEY_ID
  codeloops invite [--admin] [--for USER] [--ttl HOURS] [--json]    tenant admins: invite a user or agent
  codeloops sign METHOD URL|PATH [--file F|-]                        print a signed Authorization header for curl

Sessions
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

Server
  codeloops init [--tenant T] [--user U] [--url URL] [--data DIR]   create a tenant + admin locally and connect
  codeloops serve [--host H] [--port P] [--data DIR] [--signup invite|open] [--server-key FILE]
                    invite (default): private server, users join by invite code
                    open: anyone can sign up and create a new tenant
                    rate limits are per client address; CODELOOPS_RATE_LIMIT=off disables them
  codeloops users list | users add USER [--admin] [--agent A]        (tenant admins, over REST)
  codeloops admin tenants | admin tenant add T | admin user add T U [--admin] [--agent A]
  codeloops admin invite T [--admin] [--for USER] | admin key issue T U [--agent A] | admin key revoke KEY_ID
  codeloops admin server-key          create the server key if missing and print its path
                                                                     (operator, local --data DIR)

Debugging
  codeloops doctor [--json]           check config, server, and API key; prints a trace id to grep for
  --debug (or CODELOOPS_DEBUG=1)      print each step and HTTP call to stderr (never keys or passwords)
  CLI log: ${"$"}CODELOOPS_LOG_FILE or ~/.local/state/codeloops/cli.log (CODELOOPS_LOG_FILE=off disables)
  Server log: CODELOOPS_LOG_LEVEL=debug|info|warn|error, CODELOOPS_LOG_FORMAT=text|json (stderr)

Common flags: --tenant T (or CODELOOPS_TENANT) picks a connection, --agent NAME (or CODELOOPS_AGENT),
--url, --token (an API key), --json. Passwords: --password P, --password - (stdin), or CODELOOPS_PASSWORD.
Config: ${"$"}CODELOOPS_CONFIG or ~/.config/codeloops/config.json. Data: ${"$"}CODELOOPS_DATA or ~/.local/share/codeloops.
Server key (seals API key secrets; serve, init, admin): --server-key, ${"$"}CODELOOPS_SERVER_KEY_FILE,
or ~/.config/codeloops/server.key. Created on first use. Losing it invalidates every API key.
`

const line = (session: Session): string => {
  const project = session.project === undefined ? "" : ` [${session.project}]`
  const handoff =
    session.handoff === undefined ? "" : `  handoff: ${session.handoff.from}->${session.handoff.to ?? "any"}`
  return `${session.id}  ${session.updatedAt.slice(0, 16).replace("T", " ")}  ${session.agents.join(",")}${project}  ${session.title}  (${session.entryCount} entries)${handoff}`
}

/** Entries from a transcript file, or from stdin when file is "-". */
const loadEntries = async (io: Io, file: string) =>
  file === "-" ? parseTranscript(await io.stdin(), "stdin") : parseTranscript(await readFile(file, "utf8"), file)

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
}

const serverKeyFile = (io: Io, flags: Flags): string => flags["server-key"] ?? defaultServerKeyFile(io.env)

/** The local directory an operator manages, opened with the server key. */
const directory = async (io: Io, flags: Flags): Promise<Directory> =>
  new Directory(new Layout(flags.data ?? defaultDataDir(io.env)), await Vault.load(serverKeyFile(io, flags)))

const adminCommands = async ({ io, flags, args }: Context): Promise<void> => {
  const dir = await directory(io, flags)
  const [noun, verb, a, b] = args
  const role = flags.admin ? "admin" : "member"
  if (noun === "server-key") {
    // Loading the vault creates the key when missing; deploy scripts run this before a sandboxed serve.
    io.out(`${serverKeyFile(io, flags)}\n`)
  } else if (noun === "tenants") {
    io.out(`${(await dir.listTenants()).join("\n")}\n`)
  } else if (noun === "tenant" && verb === "add") {
    await dir.createTenant(need(a, "admin tenant add needs a tenant"))
    io.err(`created tenant ${a}\n`)
  } else if (noun === "user" && verb === "add") {
    print(io, await dir.createUser(need(a, "tenant required"), need(b, "user required"), role, flags.agent))
  } else if (isKey(noun) && verb === "issue") {
    print(io, await dir.issueToken(need(a, "tenant required"), need(b, "user required"), flags.agent))
  } else if (isKey(noun) && verb === "revoke") {
    await dir.revokeToken(need(a, "key id required"))
    io.err(`revoked ${a}\n`)
  } else if (noun === "invite") {
    const tenant = need(verb, "admin invite needs a tenant")
    const invite = await dir.createInvite(tenant, "operator", {
      role,
      ...(flags.for === undefined ? {} : { user: flags.for }),
    })
    const url = flags.url ?? `http://127.0.0.1:${flags.port ?? "4777"}`
    print(io, invite)
    io.err(`\nGive the agent:\n\n${invitePrompt(url, tenant, invite.user, invite.code)}\n`)
  } else {
    throw new UsageError(
      "admin: server-key | tenants | tenant add T | user add T U | invite T [--for U] | key issue T U | key revoke KEY_ID",
    )
  }
}

/** "token" is the older name for an API key. */
const isKey = (noun: string | undefined) => noun === "key" || noun === "token"

/** First run on the server machine: one tenant, one admin user, connection saved as a profile. */
const init = async ({ io, flags }: Context): Promise<void> => {
  const data = flags.data ?? defaultDataDir(io.env)
  const dir = await directory(io, flags)
  const tenant = flags.tenant ?? "personal"
  const user = flags.user ?? (io.env.USER ?? "me").toLowerCase().replace(/[^a-z0-9._-]/g, "-")
  if (!(await dir.hasTenant(tenant))) {
    await dir.createTenant(tenant)
  }
  const exists = (await dir.listUsers(tenant)).some((u) => u.user === user)
  const issued = exists ? await dir.issueToken(tenant, user) : await dir.createUser(tenant, user, "admin")
  const password = flags.password ?? io.env.CODELOOPS_PASSWORD
  if (password !== undefined && password !== "") {
    await dir.setPassword(tenant, user, password)
  }
  const agentKey = flags.agent === undefined ? undefined : await dir.issueToken(tenant, user, flags.agent)
  const url = flags.url ?? `http://127.0.0.1:${flags.port ?? "4777"}`
  const path = await saveProfile(io.env, {
    url,
    tenant,
    user,
    token: issued.token,
    ...(agentKey === undefined || flags.agent === undefined ? {} : { agents: { [flags.agent]: agentKey.token } }),
  })
  io.err(
    `data:   ${data}\ntenant: ${tenant}\nuser:   ${user} (${issued.role})\nconfig: ${path}\n\nNext: codeloops serve${flags.data === undefined ? "" : ` --data ${flags.data}`}\n`,
  )
  if (flags.json) {
    print(io, { tenant, user, role: issued.role, token: issued.token, url, config: path, data })
  }
}

const serveCommand = async ({ io, flags }: Context): Promise<void> => {
  const port = int(flags.port ?? io.env.PORT ?? "4777", "port") ?? 4777
  const signup = flags.signup ?? io.env.CODELOOPS_SIGNUP ?? "invite"
  if (signup !== "invite" && signup !== "open") {
    throw new UsageError("--signup must be invite or open")
  }
  const rateLimit = io.env.CODELOOPS_RATE_LIMIT ?? "on"
  if (rateLimit !== "on" && rateLimit !== "off") {
    throw new UsageError("CODELOOPS_RATE_LIMIT must be on or off")
  }
  const env = flags.debug ? { ...io.env, CODELOOPS_LOG_LEVEL: "debug" } : io.env
  await serve({
    dataDir: flags.data ?? defaultDataDir(io.env),
    hostname: flags.host ?? "127.0.0.1",
    port,
    signup,
    serverKeyFile: serverKeyFile(io, flags),
    ...(rateLimit === "off" ? { rateLimit: false as const } : {}),
    logger: loggerFromEnv(env),
  })
}

interface Check {
  readonly ok: boolean
  readonly detail: string
}

/** Check the whole path an agent uses: config, server, API key. Reports instead of throwing. */
const doctor = async (ctx: Context): Promise<void> => {
  const { io, flags, trace } = ctx
  const config = await readConfig(io.env)
  const resolved = await resolveTraced(ctx)
  const report: Record<string, unknown> = {
    cli: VERSION,
    trace: trace.id,
    config: configPath(io.env),
    profiles: Object.keys(config.profiles ?? {}),
    current: config.current,
    log: trace.logFile ?? "off",
    url: resolved.url,
    tenant: resolved.profile?.tenant,
    user: resolved.profile?.user,
    agent: resolved.agent,
    key: resolved.token === undefined ? "none" : `${resolved.keySource} (fingerprint ${fingerprint(resolved.token)})`,
  }
  const checks: Record<string, Check> = {}
  try {
    const health = await clientFor(ctx, resolved.url).health()
    checks.server = { ok: true, detail: `version ${health.version}, signup ${health.signup}` }
  } catch (error) {
    checks.server = { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
  if (resolved.token === undefined) {
    checks.auth = { ok: false, detail: "no API key. Run: codeloops connect --tenant T --user U --agent A" }
  } else if (checks.server?.ok) {
    try {
      const me = await clientFor(ctx, resolved.url, resolved.token).me()
      checks.auth = {
        ok: true,
        detail: `${me.user} (${me.role}) in ${me.tenant}${me.agent === undefined ? "" : `, agent ${me.agent}`}, key ${me.keyId ?? "-"}`,
      }
    } catch (error) {
      checks.auth = { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }
  const failed = Object.values(checks).some((check) => !check.ok)
  if (flags.json) {
    print(io, { ...report, checks })
  } else {
    for (const [name, value] of Object.entries(report)) {
      if (value !== undefined) {
        io.out(`${name.padEnd(9)}${Array.isArray(value) ? value.join(", ") || "-" : String(value)}
`)
      }
    }
    for (const [name, check] of Object.entries(checks)) {
      io.out(`${name.padEnd(9)}${check.ok ? "ok" : "FAIL"}: ${check.detail}
`)
    }
    io.out(
      `
Server side of this run: journalctl --user -u codeloops-server | grep ${trace.id}
Client side: grep ${trace.id} ${trace.logFile ?? "<log file off>"}
`,
    )
  }
  if (failed) {
    throw new DoctorFailed()
  }
}

class DoctorFailed extends Error {}

/** Print the Authorization header for one request, so curl and other raw HTTP clients can call the API. */
const sign = async (ctx: Context): Promise<void> => {
  const { io, flags, args } = ctx
  const method = need(args[0], "sign needs METHOD and URL (or a path like /v1/me)").toUpperCase()
  const target = need(args[1], "sign needs METHOD and URL (or a path like /v1/me)")
  const resolved = await resolveTraced(ctx)
  const token = need(resolved.token, "no API key. Run: codeloops connect --tenant T --user U --agent A")
  const body =
    flags.file === undefined
      ? new Uint8Array()
      : flags.file === "-"
        ? new TextEncoder().encode(await io.stdin())
        : new Uint8Array(await readFile(flags.file))
  const url = new URL(target, resolved.url).href
  io.out(`${await signRequest(signingKeyFor(token), { method, url, body })}\n`)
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
  const trace = createTracer({ env: io.env, command, debug: parsed.values.debug ?? false, err: io.err })
  const ctx: Context = { io, flags: parsed.values, args, trace }
  const handler =
    command === "init"
      ? init
      : command === "serve"
        ? serveCommand
        : command === "admin"
          ? adminCommands
          : command === "doctor"
            ? doctor
            : command === "sign"
              ? sign
              : (sessionCommands[command] ?? accountCommands[command])
  if (handler === undefined) {
    io.err(`unknown command: ${command}\n\n${HELP}`)
    return 2
  }
  trace.note("start", { args: args.length, flags: safeFlags(parsed.values) })
  const code = await execute(ctx, command, handler)
  await trace.finish({ exit: code })
  return code
}

/** Run one command handler, turning failures into a message and an exit code. */
const execute = async (ctx: Context, command: string, handler: (ctx: Context) => Promise<void>): Promise<number> => {
  const { io, trace } = ctx
  const fail = (code: number, message: string, extra = ""): number => {
    io.err(`codeloops ${command}: ${message}\n${extra}`)
    trace.note("error", { message })
    // Agents paste this line back to the human, who greps both logs for it.
    io.err(
      `trace ${trace.id}${trace.debugging ? "" : "; rerun with --debug for details"}${trace.logFile === undefined ? "" : `; log ${trace.logFile}`}\n`,
    )
    return code
  }
  try {
    await handler(ctx)
    return 0
  } catch (error) {
    if (error instanceof DoctorFailed) {
      return 1
    }
    if (error instanceof NotConnected) {
      return fail(1, error.message)
    }
    if (error instanceof UsageError) {
      return fail(2, error.message)
    }
    if (error instanceof CodeLoopsError) {
      return fail(
        1,
        error.message,
        error.status === 401
          ? `check your API key (codeloops connect, codeloops login, or codeloops init). Config: ${configPath(io.env)}\n`
          : "",
      )
    }
    if (error instanceof TypeError && /fetch|connect/i.test(error.message)) {
      return fail(1, `cannot reach the server (${error.message}). Is codeloops serve running?`)
    }
    return fail(1, error instanceof Error ? error.message : String(error))
  }
}
