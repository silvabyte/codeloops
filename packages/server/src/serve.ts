import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as Effect from "effect/Effect"
import { HttpRouter } from "effect/http"
import * as Layer from "effect/Layer"

import { Directory } from "./directory.ts"
import { routes, type Services } from "./http.ts"
import { Jq } from "./jq.ts"
import { Layout } from "./layout.ts"
import { SessionStore } from "./sessions.ts"

export const makeServices = (dataDir: string): Services => {
  const layout = new Layout(dataDir)
  return { directory: new Directory(layout), sessions: new SessionStore(layout), jq: new Jq() }
}

export interface ServeOptions {
  readonly dataDir: string
  readonly hostname: string
  readonly port: number
}

/** Serve until interrupted. */
export const serve = (options: ServeOptions) =>
  Effect.gen(function* () {
    const services = makeServices(options.dataDir)
    yield* Effect.logInfo(
      `codeloops listening on http://${options.hostname}:${options.port} (data ${options.dataDir}, docs /docs)`,
    )
    return yield* Layer.launch(
      HttpRouter.serve(routes(services)).pipe(
        Layer.provide(BunHttpServer.layer({ hostname: options.hostname, port: options.port })),
      ),
    )
  })

/**
 * A web-standard fetch handler, for tests or embedding in another Bun server.
 * Call dispose when done.
 */
export const fetchHandler = (services: Services, options: { readonly quiet?: boolean } = {}) =>
  HttpRouter.toWebHandler(routes(services), { disableLogger: options.quiet ?? false })
