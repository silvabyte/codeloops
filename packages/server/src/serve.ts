import { type SignupMode, VERSION } from "@codeloops/api"
import { HttpRouter } from "effect/http"

import { Directory } from "./directory.ts"
import { routes, type Services } from "./http.ts"
import { Jq } from "./jq.ts"
import { Layout } from "./layout.ts"
import { type Logger, silentLogger } from "./log.ts"
import { type LimitOverrides, RateLimiter, rateLimited } from "./ratelimit.ts"
import { SessionStore } from "./sessions.ts"
import { NonceCache } from "./signing.ts"
import { traced } from "./trace.ts"
import { Vault } from "./vault.ts"

/** Rate limits are on by default; pass overrides, or false to turn them off. */
export interface ServiceOptions {
  /** Seals API key secrets at rest. See vault.ts. */
  readonly vault: Vault
  /** Defaults to invite: a private server where only invited users join. */
  readonly signup?: SignupMode
  readonly logger?: Logger
  readonly rateLimit?: LimitOverrides | false
}

export const makeServices = (dataDir: string, options: ServiceOptions): Services => {
  const layout = new Layout(dataDir)
  return {
    directory: new Directory(layout, options.vault),
    sessions: new SessionStore(layout),
    jq: new Jq(),
    signup: options.signup ?? "invite",
    logger: options.logger ?? silentLogger,
    nonces: new NonceCache(),
    limiter: options.rateLimit === false ? undefined : new RateLimiter({ limits: options.rateLimit ?? {} }),
  }
}

export interface ServeOptions {
  readonly dataDir: string
  readonly hostname: string
  readonly port: number
  /** Server key file; created on first start. See Vault.load. */
  readonly serverKeyFile: string
  readonly signup?: SignupMode
  /** Defaults to silent. The CLI passes loggerFromEnv(process.env). */
  readonly logger?: Logger
  /** Rate limit overrides, or false to turn limits off. See ratelimit.ts. */
  readonly rateLimit?: LimitOverrides | false
}

/**
 * A web-standard fetch handler, for tests or embedding in another Bun server.
 * Every request gets an x-request-id and, when services.logger is enabled,
 * one structured log line. Pass the socket peer address as the second
 * argument so rate limits key on the real client. Call dispose when done.
 */
export const fetchHandler = (services: Services) => {
  const { handler, dispose } = HttpRouter.toWebHandler(routes(services), { disableLogger: true })
  const inner = (request: Request) => handler(request)
  const limited = services.limiter === undefined ? inner : rateLimited(inner, services.limiter)
  return { handler: traced(limited, services.logger), dispose }
}

/** Serve until SIGINT or SIGTERM. Logs go to stderr so stdout stays clean. */
export const serve = async (options: ServeOptions): Promise<void> => {
  const logger = options.logger ?? silentLogger
  const services = makeServices(options.dataDir, {
    vault: await Vault.load(options.serverKeyFile),
    ...(options.signup === undefined ? {} : { signup: options.signup }),
    ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
    logger,
  })
  const { handler, dispose } = fetchHandler(services)
  const server = Bun.serve({
    hostname: options.hostname,
    port: options.port,
    fetch: (request, bun) => handler(request, bun.requestIP(request)?.address),
  })
  logger.info("server.start", {
    url: `http://${options.hostname}:${server.port}`,
    version: VERSION,
    data: options.dataDir,
    signup: services.signup,
    serverKey: options.serverKeyFile,
    rateLimit: services.limiter === undefined ? "off" : "on",
    logLevel: logger.level,
    docs: "/docs",
  })
  await new Promise<void>((resolve) => {
    const stop = (signal: string) => {
      logger.info("server.stop", { signal })
      resolve()
    }
    process.once("SIGINT", () => stop("SIGINT"))
    process.once("SIGTERM", () => stop("SIGTERM"))
  })
  await server.stop()
  await dispose()
}
