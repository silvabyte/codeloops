/**
 * Accounts and onboarding: connect, signup, login, API keys, invites.
 *
 * `codeloops connect` is the agent-first entry point. Given a tenant and a
 * user it reuses a saved login, or logs in with a password, or signs up with
 * an invite (or openly, on servers that allow it). Then it issues the calling
 * agent its own API key, saves the connection as a profile, and prints the
 * agent instructions.
 */
import { randomBytes } from "node:crypto"
import { CodeLoopsError, type IssuedToken } from "@codeloops/client"

import { type Context, clientFor, connect, need, print, resolveTraced, UsageError } from "./cli-kit.ts"
import { DEFAULT_URL, type Profile, pick, readConfig, removeProfile, saveProfile, writeConfig } from "./config.ts"

/** Agent instructions. Filled in with the connection when one is known. */
const agentPrompt = (who: { tenant?: string; user?: string; agent?: string } = {}): string => {
  const tenant = who.tenant ?? "<tenant>"
  const user = who.user ?? "<user>"
  const agent = who.agent ?? "<you>"
  const pinned =
    who.tenant === undefined
      ? ""
      : `This work belongs to tenant \`${tenant}\`: pass \`--tenant ${tenant}\` on every command (or set CODELOOPS_TENANT=${tenant}).\n`
  return `## CodeLoops (shared session history across agents)

Use the \`codeloops\` CLI to save and resume work across agents (Claude, Codex, Cursor, Grok, ...).
Always pass your own agent name with --agent (or set CODELOOPS_AGENT).
${pinned}
- Connect once per tenant: \`codeloops connect --tenant ${tenant} --user ${user} --agent ${agent}\`
  If it asks for an invite code or password, ask the human for it and rerun with --invite or --password.
  Several tenants (for example personal and work)? Add \`--tenant <tenant>\` to commands, or set CODELOOPS_TENANT.
- Find earlier work: \`codeloops find "<topic>" [--from claude] [--project xyz]\`
- Pick a session up with full context: \`codeloops pickup "<topic or session id>" --agent ${agent}\`
  Read the printed briefing, then continue the work.
- Record progress: \`codeloops append <id> --agent ${agent} --role assistant "<what you did>"\`
- Before stopping, hand off: \`codeloops handoff <id> --agent ${agent} --to <next agent> --note "<state, next steps>"\`
- Save a brand new session: \`codeloops save --agent ${agent} --title "<title>" --project <p> --note "<handoff note>"\`
- Ad hoc questions: \`codeloops query '<jq filter>' --scope entries\`
`
}

/** True when the key still authenticates against url. Other failures propagate. */
const works = async (ctx: Context, url: string, token: string): Promise<boolean> => {
  try {
    await clientFor(ctx, url, token).me()
    return true
  } catch (error) {
    if (error instanceof CodeLoopsError && error.status === 401) {
      return false
    }
    throw error
  }
}

/** --password P, --password - (first stdin line), or CODELOOPS_PASSWORD. */
const passwordFrom = async ({ io, flags }: Context): Promise<string | undefined> => {
  if (flags.password === "-") {
    return (await io.stdin()).split("\n")[0]?.trim()
  }
  return pick(flags.password, io.env.CODELOOPS_PASSWORD)
}

interface Target {
  readonly url: string
  readonly tenant: string
  readonly user: string
  readonly agent: string | undefined
  /** The saved profile for this tenant, when it is for the same user and server. */
  readonly saved: Profile | undefined
}

const target = async (ctx: Context, verb: string): Promise<Target> => {
  const t = await resolveTarget(ctx, verb)
  ctx.trace.note(`${verb}.target`, {
    url: t.url,
    tenant: t.tenant,
    user: t.user,
    agent: t.agent,
    savedLogin: t.saved !== undefined,
  })
  return t
}

const resolveTarget = async ({ io, flags }: Context, verb: string): Promise<Target> => {
  const config = await readConfig(io.env)
  const tenant = need(pick(flags.tenant, io.env.CODELOOPS_TENANT), `${verb} needs --tenant`)
  const existing = config.profiles?.[tenant]
  const user = need(pick(flags.user, existing?.user), `${verb} needs --user`)
  const url = pick(flags.url, io.env.CODELOOPS_URL, existing?.url) ?? DEFAULT_URL
  const saved = existing?.user === user && existing.url === url ? existing : undefined
  return { url, tenant, user, agent: pick(flags.agent, io.env.CODELOOPS_AGENT), saved }
}

const joinHelp = (t: Target): string =>
  `To join it, ask an admin of ${t.tenant} to run \`codeloops invite --for ${t.user}\`, then rerun with --invite CODE. ` +
  `If you already have an account, rerun with --password (or CODELOOPS_PASSWORD).`

const signupFor = async (ctx: Context, t: Target, password?: string, invite?: string): Promise<IssuedToken> => {
  try {
    return await clientFor(ctx, t.url).signup({
      tenant: t.tenant,
      user: t.user,
      ...(password === undefined ? {} : { password }),
      ...(invite === undefined ? {} : { invite }),
    })
  } catch (error) {
    if (error instanceof CodeLoopsError && error.status === 409 && invite === undefined) {
      throw new Error(`tenant ${t.tenant} already exists on ${t.url}. ${joinHelp(t)}`)
    }
    throw error
  }
}

/** The user's key, how it was obtained, and a generated password to show once when a tenant was created. */
interface UserKey {
  readonly token: string
  readonly via: string
  readonly recovery?: string
}

/** A password for a new tenant when the caller gave none: 24 base64url characters, about 144 bits. */
const recoveryPassword = (): string => randomBytes(18).toString("base64url")

/** Create a new tenant on an open server. Generates a recovery password when none was given. */
const createTenant = async (ctx: Context, t: Target, password: string | undefined): Promise<UserKey> => {
  const recovery = password === undefined ? recoveryPassword() : undefined
  const issued = await signupFor(ctx, t, password ?? recovery)
  return { token: issued.token, via: "signup", ...(recovery === undefined ? {} : { recovery }) }
}

const loginFor = async (ctx: Context, t: Target, password: string): Promise<IssuedToken> =>
  clientFor(ctx, t.url).login({ tenant: t.tenant, user: t.user, password })

/**
 * The user's own key for the target, trying in order: --token, the saved
 * login, --invite, --password (signing up instead on an open server when the
 * login fails because the tenant is new), then open signup.
 */
const userKey = async (ctx: Context, t: Target): Promise<UserKey> => {
  const { flags } = ctx
  if (flags.token !== undefined) {
    const me = await clientFor(ctx, t.url, flags.token).me()
    if (me.tenant !== t.tenant || me.user !== t.user) {
      throw new Error(`that API key belongs to ${me.user} in tenant ${me.tenant}, not ${t.user} in ${t.tenant}`)
    }
    return { token: flags.token, via: "API key" }
  }
  if (t.saved !== undefined && (await works(ctx, t.url, t.saved.token))) {
    return { token: t.saved.token, via: "saved login" }
  }
  const password = await passwordFrom(ctx)
  if (flags.invite !== undefined) {
    return { token: (await signupFor(ctx, t, password, flags.invite)).token, via: "invite" }
  }
  const open = (await clientFor(ctx, t.url).health()).signup === "open"
  ctx.trace.note("connect.server", { signup: open ? "open" : "invite", passwordSet: password !== undefined })
  if (password !== undefined) {
    try {
      return { token: (await loginFor(ctx, t, password)).token, via: "password" }
    } catch (error) {
      // On an open server a failed login may just mean "new here": try creating the tenant.
      if (!(open && error instanceof CodeLoopsError && error.status === 401)) {
        throw error
      }
      return await createTenant(ctx, t, password).catch(() => {
        throw error
      })
    }
  }
  if (open) {
    return createTenant(ctx, t, undefined)
  }
  throw new Error(`${t.url} is invite-only and you have no saved login for ${t.tenant}. ${joinHelp(t)}`)
}

/**
 * Save the connection with the user's key, plus a key of the agent's own
 * when an agent is named (reused if it still works), and report.
 */
const finish = async (ctx: Context, t: Target, base: UserKey): Promise<void> => {
  const { io, flags } = ctx
  const agents: Record<string, string> = { ...(t.saved?.token === base.token ? t.saved.agents : {}) }
  ctx.trace.note("connect.userKey", { via: base.via })
  let active = base.token
  if (t.agent !== undefined) {
    const kept = agents[t.agent]
    const reuse = kept !== undefined && (await works(ctx, t.url, kept))
    active =
      reuse && kept !== undefined ? kept : (await clientFor(ctx, t.url, base.token).createKey({ agent: t.agent })).token
    ctx.trace.note("connect.agentKey", { agent: t.agent, action: reuse ? "reused" : "issued" })
    agents[t.agent] = active
  }
  const config = await saveProfile(io.env, {
    url: t.url,
    tenant: t.tenant,
    user: t.user,
    token: base.token,
    ...(Object.keys(agents).length === 0 ? {} : { agents }),
  })
  const me = await clientFor(ctx, t.url, active).me()
  ctx.trace.note("connect.done", { tenant: me.tenant, user: me.user, role: me.role, agent: me.agent, keyId: me.keyId })
  if (flags.json) {
    print(io, {
      ...me,
      url: t.url,
      via: base.via,
      config,
      ...(base.recovery === undefined ? {} : { recoveryPassword: base.recovery }),
    })
    return
  }
  io.err(
    `connected to ${t.url} as ${me.user} (${me.role}) in tenant ${me.tenant}` +
      `${me.agent === undefined ? "" : ` for agent ${me.agent}`} via ${base.via}. Config: ${config}\n\n`,
  )
  if (base.recovery !== undefined) {
    io.err(
      `Created tenant ${me.tenant}. Its password, shown once:\n\n  ${base.recovery}\n\n` +
        `Give it to the human to keep in a password manager. It logs ${me.user} in from another machine:\n` +
        `  codeloops login --tenant ${me.tenant} --user ${me.user} --password -\n` +
        `Change it with: codeloops passwd --password -\n\n`,
    )
  }
  io.out(agentPrompt({ tenant: me.tenant, user: me.user, ...(me.agent === undefined ? {} : { agent: me.agent }) }))
}

/** Revoke every key a profile holds, best effort, using each key on itself. */
const revokeAll = async (ctx: Context, profile: Profile): Promise<void> => {
  for (const token of new Set([...Object.values(profile.agents ?? {}), profile.token])) {
    try {
      const client = clientFor(ctx, profile.url, token)
      const { keyId } = await client.me()
      if (keyId !== undefined) {
        await client.revokeKey(keyId)
      }
    } catch (error) {
      if (!(error instanceof CodeLoopsError && error.status === 401)) {
        ctx.io.err(`could not revoke a key: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
  }
}

export const accountCommands: Record<string, (ctx: Context) => Promise<void>> = {
  async connect(ctx) {
    const t = await target(ctx, "connect")
    await finish(ctx, t, await userKey(ctx, t))
  },

  async signup(ctx) {
    const t = await target(ctx, "signup")
    const password = await passwordFrom(ctx)
    const key =
      ctx.flags.invite === undefined
        ? await createTenant(ctx, t, password)
        : { token: (await signupFor(ctx, t, password, ctx.flags.invite)).token, via: "signup" }
    await finish(ctx, { ...t, saved: undefined }, key)
  },

  async login(ctx) {
    const { io, flags } = ctx
    if (flags.token !== undefined) {
      const url = pick(flags.url, io.env.CODELOOPS_URL) ?? DEFAULT_URL
      const me = await clientFor(ctx, url, flags.token).me()
      const agent = pick(flags.agent, io.env.CODELOOPS_AGENT)
      const t = { url, tenant: me.tenant, user: me.user, agent, saved: undefined }
      await finish(ctx, t, { token: flags.token, via: "API key" })
      return
    }
    const t = await target(ctx, "login")
    const password = need(await passwordFrom(ctx), "login needs --password, --password -, or CODELOOPS_PASSWORD")
    await finish(ctx, { ...t, saved: undefined }, { token: (await loginFor(ctx, t, password)).token, via: "password" })
  },

  async use({ io, args }) {
    const tenant = need(args[0], "use needs a tenant")
    const config = await readConfig(io.env)
    if (config.profiles?.[tenant] === undefined) {
      throw new Error(`not connected to tenant ${tenant}. Run: codeloops connect --tenant ${tenant} --user <you>`)
    }
    await writeConfig(io.env, { ...config, current: tenant })
    io.err(`now using tenant ${tenant}\n`)
  },

  async logout(ctx) {
    const { io } = ctx
    const { profile } = await resolveTraced(ctx)
    if (profile === undefined) {
      throw new Error("no saved connection to log out of")
    }
    await revokeAll(ctx, profile)
    await removeProfile(io.env, profile.tenant)
    io.err(`logged out of ${profile.tenant}; its API keys are revoked\n`)
  },

  async passwd(ctx) {
    const { io } = ctx
    const { client } = await connect(ctx)
    await client.setPassword(
      need(await passwordFrom(ctx), "passwd needs --password, --password -, or CODELOOPS_PASSWORD"),
    )
    io.err("password set. Log in from another machine with: codeloops login --tenant T --user U --password -\n")
  },

  async keys(ctx) {
    const { io, flags, args } = ctx
    const { client } = await connect(ctx)
    const [verb, id] = args
    if (verb === "create") {
      print(io, await client.createKey(flags.agent === undefined ? {} : { agent: flags.agent }))
    } else if (verb === "revoke") {
      print(io, await client.revokeKey(need(id, "keys revoke needs a key id")))
    } else if (verb === undefined || verb === "list") {
      const { keys } = await client.keys()
      if (flags.json) {
        print(io, keys)
        return
      }
      for (const key of keys) {
        io.out(`${key.id}  ${key.user}  ${key.agent ?? "-"}  ${key.createdAt}\n`)
      }
    } else {
      throw new UsageError("keys: list | create [--agent A] | revoke KEY_ID")
    }
  },

  async invite(ctx) {
    const { io, flags } = ctx
    const { client, url } = await connect(ctx)
    const ttl = flags.ttl === undefined ? undefined : Number(flags.ttl)
    if (ttl !== undefined && !Number.isInteger(ttl)) {
      throw new UsageError("--ttl must be a whole number of hours")
    }
    const invite = await client.invite({
      ...(flags.admin ? { role: "admin" as const } : {}),
      ...(flags.for === undefined ? {} : { user: flags.for }),
      ...(ttl === undefined ? {} : { ttlHours: ttl }),
    })
    if (flags.json) {
      print(io, { ...invite, url })
      return
    }
    io.err(`single-use invite into ${invite.tenant} (${invite.role}), expires ${invite.expiresAt}. Give the agent:\n\n`)
    io.out(`${invitePrompt(url, invite.tenant, invite.user, invite.code)}\n`)
  },

  async prompt(ctx) {
    const { io, flags } = ctx
    const { profile } = await resolveTraced(ctx).catch(() => ({ profile: undefined }))
    // Only an explicit --agent: this text is often appended to a file every agent reads.
    const agent = flags.agent
    io.out(
      agentPrompt({
        ...(profile === undefined ? {} : { tenant: profile.tenant, user: profile.user }),
        ...(agent === undefined ? {} : { agent }),
      }),
    )
  },
}

/** The one-line prompt a human pastes to an agent to onboard it. */
export const invitePrompt = (url: string, tenant: string, user: string | undefined, code: string): string =>
  `Connect yourself to CodeLoops: run \`codeloops connect --url ${url} --tenant ${tenant} --user ${user ?? "<user>"} --invite ${code} --agent <your agent name>\`, then follow the instructions it prints.`
