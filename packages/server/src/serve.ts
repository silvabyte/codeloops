import { type AuthMode, type SignupMode, VERSION } from "@codeloops/api"
import { HttpRouter } from "effect/http"

import { Directory } from "./directory.ts"
import { routes, type Services } from "./http.ts"
import { Jq } from "./jq.ts"
import { Layout } from "./layout.ts"
import { type Logger, silentLogger } from "./log.ts"
import { SessionStore } from "./sessions.ts"
import { NonceCache } from "./signing.ts"
import { traced } from "./trace.ts"

/**
 * signup defaults to invite: a private server where only invited users join.
 * auth defaults to any: bearer tokens and signed requests are both accepted.
 */
export const makeServices = (
  dataDir: string,
  options: { readonly signup?: SignupMode; readonly auth?: AuthMode; readonly logger?: Logger } = {},
): Services => {
  const layout = new Layout(dataDir)
  return {
    directory: new Directory(layout),
    sessions: new SessionStore(layout),
    jq: new Jq(),
    signup: options.signup ?? "invite",
    logger: options.logger ?? silentLogger,
    auth: options.auth ?? "any",
    nonces: new NonceCache(),
  }
}

export interface ServeOptions {
  readonly dataDir: string
  readonly hostname: string
  readonly port: number
  readonly signup?: SignupMode
  readonly auth?: AuthMode
  /** Defaults to silent. The CLI passes loggerFromEnv(process.env). */
  readonly logger?: Logger
}

/**
 * A web-standard fetch handler, for tests or embedding in another Bun server.
 * Every request gets an x-request-id and, when services.logger is enabled,
 * one structured log line. Call dispose when done.
 */
export const fetchHandler = (services: Services) => {
  const { handler, dispose } = HttpRouter.toWebHandler(routes(services), { disableLogger: true })
  return { handler: traced(handler, services.logger), dispose }
}

/** Serve until SIGINT or SIGTERM. Logs go to stderr so stdout stays clean. */
export const serve = async (options: ServeOptions): Promise<void> => {
  const logger = options.logger ?? silentLogger
  const services = makeServices(options.dataDir, {
    ...(options.signup === undefined ? {} : { signup: options.signup }),
    ...(options.auth === undefined ? {} : { auth: options.auth }),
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
    auth: services.auth,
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
