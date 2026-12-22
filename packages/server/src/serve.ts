import type { SignupMode } from "@codeloops/api"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as Effect from "effect/Effect"
import { HttpRouter } from "effect/http"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { Directory } from "./directory.ts"
import { routes, type Services } from "./http.ts"
import { Jq } from "./jq.ts"
import { Layout } from "./layout.ts"
import { SessionStore } from "./sessions.ts"

/** signup defaults to invite: a private server where only invited users join. */
export const makeServices = (dataDir: string, options: { readonly signup?: SignupMode } = {}): Services => {
  const layout = new Layout(dataDir)
  return {
    directory: new Directory(layout),
    sessions: new SessionStore(layout),
    jq: new Jq(),
    signup: options.signup ?? "invite",
  }
}

export interface ServeOptions {
  readonly dataDir: string
  readonly hostname: string
  readonly port: number
  readonly signup?: SignupMode
}

/** Serve until interrupted. Logs go to stderr so stdout stays clean. */
export const serve = (options: ServeOptions) =>
  Effect.gen(function* () {
    const services = makeServices(options.dataDir, options.signup === undefined ? {} : { signup: options.signup })
    yield* Effect.logInfo(
      `codeloops listening on http://${options.hostname}:${options.port} (data ${options.dataDir}, signup ${services.signup}, docs /docs)`,
    )
    return yield* Layer.launch(
      HttpRouter.serve(routes(services)).pipe(
        Layer.provide(BunHttpServer.layer({ hostname: options.hostname, port: options.port })),
      ),
    )
  }).pipe(Effect.provideService(Logger.LogToStderr, true))

/**
 * A web-standard fetch handler, for tests or embedding in another Bun server.
 * Call dispose when done.
 */
export const fetchHandler = (services: Services, options: { readonly quiet?: boolean } = {}) =>
  HttpRouter.toWebHandler(routes(services), { disableLogger: options.quiet ?? false })
