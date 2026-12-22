import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type Env = Readonly<Record<string, string | undefined>>

/** One connection: a server, a tenant, a user, and their API keys. */
export interface Profile {
  readonly url: string
  readonly tenant: string
  readonly user: string
  /** The user's own API key. */
  readonly token: string
  /** Per-agent API keys, so each agent can be revoked on its own. */
  readonly agents?: Readonly<Record<string, string>>
}

/**
 * The client config file. Profiles are keyed by tenant; current is the one
 * used when neither --tenant nor CODELOOPS_TENANT picks another. url, token,
 * and agent at the top level are the pre-profile format and still work.
 */
export interface ClientConfig {
  readonly current?: string
  readonly profiles?: Readonly<Record<string, Profile>>
  readonly url?: string
  readonly token?: string
  readonly agent?: string
}

export const DEFAULT_URL = "http://127.0.0.1:4777"

const xdg = (env: Env, name: string, fallback: string): string => env[name] ?? join(env.HOME ?? homedir(), fallback)

/** $CODELOOPS_CONFIG, else $XDG_CONFIG_HOME/codeloops/config.json. */
export const configPath = (env: Env): string =>
  env.CODELOOPS_CONFIG ?? join(xdg(env, "XDG_CONFIG_HOME", ".config"), "codeloops", "config.json")

/** $CODELOOPS_DATA, else $XDG_DATA_HOME/codeloops. */
export const defaultDataDir = (env: Env): string =>
  env.CODELOOPS_DATA ?? join(xdg(env, "XDG_DATA_HOME", join(".local", "share")), "codeloops")

/** $CODELOOPS_SERVER_KEY_FILE, else $XDG_CONFIG_HOME/codeloops/server.key. Kept out of the data directory. */
export const defaultServerKeyFile = (env: Env): string =>
  env.CODELOOPS_SERVER_KEY_FILE ?? join(xdg(env, "XDG_CONFIG_HOME", ".config"), "codeloops", "server.key")

export const readConfig = async (env: Env): Promise<ClientConfig> => {
  try {
    return JSON.parse(await readFile(configPath(env), "utf8")) as ClientConfig
  } catch {
    return {}
  }
}

export const writeConfig = async (env: Env, config: ClientConfig): Promise<string> => {
  const path = configPath(env)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  await chmod(path, 0o600)
  return path
}

/** Add or replace the profile for profile.tenant and make it current. */
export const saveProfile = async (env: Env, profile: Profile): Promise<string> => {
  const config = await readConfig(env)
  return writeConfig(env, {
    ...config,
    current: profile.tenant,
    profiles: { ...config.profiles, [profile.tenant]: profile },
  })
}

/** Drop a profile. current is cleared when it pointed at it. */
export const removeProfile = async (env: Env, tenant: string): Promise<string> => {
  const { current, profiles: all, ...rest } = await readConfig(env)
  const { [tenant]: _removed, ...profiles } = all ?? {}
  return writeConfig(env, { ...rest, ...(current === tenant ? {} : { current }), profiles })
}

/** First value that is set and not empty. An empty variable counts as unset. */
export const pick = (...values: ReadonlyArray<string | undefined>): string | undefined =>
  values.find((value) => value !== undefined && value !== "")

export class NotConnected extends Error {}

export interface ResolvedClient {
  readonly url: string
  readonly token: string | undefined
  readonly agent: string | undefined
  readonly profile: Profile | undefined
  /** Where the API key came from, for diagnostics. Never the key itself. */
  readonly keySource: "flag or CODELOOPS_TOKEN" | "profile agent key" | "profile user key" | "legacy config" | "none"
}

/**
 * Flags beat environment, environment beats the config file. The profile is
 * picked by --tenant, CODELOOPS_TENANT, then current. Its keys are only sent
 * to the profile's own server, and an agent's own key wins over the user key.
 */
export const resolveClient = async (
  env: Env,
  flags: { url?: string; token?: string; agent?: string; tenant?: string },
): Promise<ResolvedClient> => {
  const file = await readConfig(env)
  const agent = pick(flags.agent, env.CODELOOPS_AGENT, file.agent)
  const explicitToken = pick(flags.token, env.CODELOOPS_TOKEN)
  const explicitUrl = pick(flags.url, env.CODELOOPS_URL)
  const chosen = pick(flags.tenant, env.CODELOOPS_TENANT)
  const name = chosen ?? file.current
  const profile = name === undefined ? undefined : file.profiles?.[name]
  if (chosen !== undefined && profile === undefined && explicitToken === undefined) {
    throw new NotConnected(
      `not connected to tenant ${chosen}. Run: codeloops connect --tenant ${chosen} --user <you>${agent === undefined ? "" : ` --agent ${agent}`}`,
    )
  }
  if (profile !== undefined) {
    const url = explicitUrl ?? profile.url
    const own = url === profile.url
    const agentKey = agent === undefined ? undefined : profile.agents?.[agent]
    const token = explicitToken ?? (own ? pick(agentKey, profile.token) : undefined)
    return {
      url,
      token,
      agent,
      profile,
      keySource:
        explicitToken !== undefined
          ? "flag or CODELOOPS_TOKEN"
          : token === undefined
            ? "none"
            : pick(agentKey) !== undefined
              ? "profile agent key"
              : "profile user key",
    }
  }
  const token = pick(explicitToken, file.token)
  return {
    url: pick(explicitUrl, file.url) ?? DEFAULT_URL,
    token,
    agent,
    profile: undefined,
    keySource: explicitToken !== undefined ? "flag or CODELOOPS_TOKEN" : token === undefined ? "none" : "legacy config",
  }
}
