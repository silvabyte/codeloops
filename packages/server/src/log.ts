/**
 * Structured, single-line logs for the server. One line per event, on stderr.
 *
 * CODELOOPS_LOG_LEVEL: debug | info (default) | warn | error
 * CODELOOPS_LOG_FORMAT: text (default, key=value) | json (one object per line)
 *
 * Under systemd (JOURNAL_STREAM set) text lines drop the timestamp, which
 * journald adds, and carry a syslog priority prefix so `journalctl -p warning`
 * works. Secrets never belong in fields; redact() is a second line of defense.
 */
import { createHash } from "node:crypto"

export type LogLevel = "debug" | "info" | "warn" | "error"
export type LogFormat = "text" | "json"
export type Fields = Readonly<Record<string, unknown>>

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const SYSLOG: Record<LogLevel, number> = { debug: 7, info: 6, warn: 4, error: 3 }

/** Field names whose values are never logged. */
const SECRET_KEY =
  /^(pass(word)?|secret|token|authorization|cookie|invite|code|key|api_?key|credential|bearer)$|(password|secret|token)$/i
/** API keys (cl_...) and invite codes (clinv_...) that slip into free text. */
const SECRET_TEXT = /\b(clinv_|cl_)[A-Za-z0-9_-]{8,}/g

export const REDACTED = "[redacted]"

/** A stable, non-reversible fingerprint of a secret, for correlating without revealing it. */
export const fingerprint = (secret: string): string => createHash("sha256").update(secret).digest("hex").slice(0, 10)

export const scrub = (text: string): string =>
  text.replace(SECRET_TEXT, (_match, prefix: string) => `${prefix}${REDACTED}`)

export const redact = (fields: Fields): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue
    }
    out[key] = SECRET_KEY.test(key) ? REDACTED : typeof value === "string" ? scrub(value) : value
  }
  return out
}

const quote = (value: unknown): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text === "" || /[\s"=]/.test(text) ? JSON.stringify(text) : text
}

export interface Logger {
  readonly level: LogLevel
  readonly enabled: (level: LogLevel) => boolean
  readonly log: (level: LogLevel, event: string, fields?: Fields) => void
  readonly debug: (event: string, fields?: Fields) => void
  readonly info: (event: string, fields?: Fields) => void
  readonly warn: (event: string, fields?: Fields) => void
  readonly error: (event: string, fields?: Fields) => void
}

export interface LoggerOptions {
  readonly level?: LogLevel
  readonly format?: LogFormat
  /** Omit the timestamp and add a syslog priority prefix, for journald. */
  readonly journald?: boolean
  readonly write?: (line: string) => void
}

export const createLogger = (options: LoggerOptions = {}): Logger => {
  const level = options.level ?? "info"
  const format = options.format ?? "text"
  const journald = options.journald ?? false
  const write = options.write ?? ((line: string) => process.stderr.write(line))
  const enabled = (at: LogLevel) => RANK[at] >= RANK[level]
  const log = (at: LogLevel, event: string, fields: Fields = {}) => {
    if (!enabled(at)) {
      return
    }
    const safe = redact(fields)
    if (format === "json") {
      const head = { ts: new Date().toISOString(), level: at, event }
      // Fields may not override the line's own ts, level, or event.
      write(`${JSON.stringify(Object.assign({ ...head }, safe, head))}\n`)
      return
    }
    const pairs = Object.entries(safe).map(([key, value]) => `${key}=${quote(value)}`)
    const head = journald ? `<${SYSLOG[at]}>${at.toUpperCase()}` : `${new Date().toISOString()} ${at.toUpperCase()}`
    write(`${[head, event, ...pairs].join(" ")}\n`)
  }
  return {
    level,
    enabled,
    log,
    debug: (event, fields) => log("debug", event, fields),
    info: (event, fields) => log("info", event, fields),
    warn: (event, fields) => log("warn", event, fields),
    error: (event, fields) => log("error", event, fields),
  }
}

/** A logger configured from CODELOOPS_LOG_LEVEL, CODELOOPS_LOG_FORMAT, and JOURNAL_STREAM. */
export const loggerFromEnv = (env: Readonly<Record<string, string | undefined>>): Logger => {
  const level = env.CODELOOPS_LOG_LEVEL?.toLowerCase()
  const format = env.CODELOOPS_LOG_FORMAT?.toLowerCase()
  return createLogger({
    level: level === "debug" || level === "warn" || level === "error" ? level : "info",
    format: format === "json" ? "json" : "text",
    journald: env.JOURNAL_STREAM !== undefined && env.JOURNAL_STREAM !== "",
  })
}

/** A logger that drops everything, for tests and embedding. */
export const silentLogger = createLogger({ level: "error", write: () => {} })
