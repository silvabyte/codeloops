import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type Env = Readonly<Record<string, string | undefined>>

export interface ClientConfig {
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

/** First value that is set and not empty. An empty variable counts as unset. */
const pick = (...values: ReadonlyArray<string | undefined>): string | undefined =>
  values.find((value) => value !== undefined && value !== "")

/** Flags beat environment, environment beats the config file. */
export const resolveClient = async (env: Env, flags: { url?: string; token?: string; agent?: string }) => {
  const file = await readConfig(env)
  return {
    url: pick(flags.url, env.CODELOOPS_URL, file.url) ?? DEFAULT_URL,
    token: pick(flags.token, env.CODELOOPS_TOKEN, file.token),
    agent: pick(flags.agent, env.CODELOOPS_AGENT, file.agent),
  }
}
