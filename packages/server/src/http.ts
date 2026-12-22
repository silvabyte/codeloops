import {
  Authentication,
  CodeLoopsApi,
  Conflict,
  CurrentPrincipal,
  Forbidden,
  InvalidQuery,
  NotFound,
  RateLimited,
  type SignupMode,
  Unauthorized,
  VERSION,
} from "@codeloops/api"
import * as Effect from "effect/Effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

import type { Directory } from "./directory.ts"
import type { Jq } from "./jq.ts"
import type { SessionStore } from "./sessions.ts"

export interface Services {
  readonly directory: Directory
  readonly sessions: SessionStore
  readonly jq: Jq
  /** Who may sign up without an operator. See SignupMode in packages/api. */
  readonly signup: SignupMode
}

type DomainError = NotFound | Forbidden | Conflict | InvalidQuery | Unauthorized | RateLimited

const DOMAIN_ERRORS = [NotFound, Forbidden, Conflict, InvalidQuery, Unauthorized, RateLimited] as const

const isDomainError = (error: unknown): error is DomainError => DOMAIN_ERRORS.some((kind) => error instanceof kind)

/**
 * Bridge the promise based storage core into Effect. Domain errors stay typed
 * and map to their HTTP status; anything else is a defect and becomes a 500.
 */
const lift = <A>(task: () => Promise<A>): Effect.Effect<A, DomainError> =>
  Effect.flatMap(
    Effect.promise(() =>
      task().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ),
    (result) => {
      if (result.ok) {
        return Effect.succeed(result.value)
      }
      return isDomainError(result.error) ? Effect.fail(result.error) : Effect.die(result.error)
    },
  )

// biome-ignore lint/suspicious/noExplicitAny: constructor parameter lists vary per error class.
type ErrorClass = abstract new (...args: any) => DomainError

/** Narrow a lifted effect to the errors an endpoint declares; anything else is a defect. */
const only =
  <const K extends ReadonlyArray<ErrorClass>>(...allowed: K) =>
  <A>(effect: Effect.Effect<A, DomainError>): Effect.Effect<A, InstanceType<K[number]>> =>
    Effect.catch(effect, (error) =>
      allowed.some((kind) => error instanceof kind) ? Effect.fail(error as InstanceType<K[number]>) : Effect.die(error),
    )

/** The authenticated caller. */
const currentPrincipal = Effect.service(CurrentPrincipal)

const authenticationLayer = ({ directory }: Services) =>
  Layer.succeed(
    Authentication,
    Authentication.of({
      bearer: (httpEffect, { credential }) =>
        Effect.gen(function* () {
          const caller = yield* Effect.promise(() => directory.authenticate(Redacted.value(credential)))
          if (caller === undefined) {
            return yield* new Unauthorized({ message: "missing, unknown, or revoked API key" })
          }
          return yield* Effect.provideService(httpEffect, CurrentPrincipal, caller)
        }),
    }),
  )

const systemHandlers = ({ signup }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "system", (handlers) =>
    handlers.handle("health", () => Effect.succeed({ ok: true, version: VERSION, signup })),
  )

const authHandlers = ({ directory, signup }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "auth", (handlers) =>
    handlers
      .handle("signup", ({ payload }) => lift(() => directory.signup(signup, payload)).pipe(only(Forbidden, Conflict)))
      .handle("login", ({ payload }) =>
        lift(() => directory.login(payload.tenant, payload.user, payload.password, payload.agent)).pipe(
          only(Unauthorized, RateLimited),
        ),
      ),
  )

const accountHandlers = ({ directory }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "account", (handlers) =>
    handlers
      .handle("keys", () =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.listKeys(principal)).pipe(
            Effect.map((keys) => ({ keys })),
            Effect.orDie,
          ),
        ),
      )
      .handle("createKey", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.issueToken(principal.tenant, principal.user, payload.agent)).pipe(Effect.orDie),
        ),
      )
      .handle("revokeKey", ({ params }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.revokeKey(principal, params.id)).pipe(only(NotFound)),
        ),
      )
      .handle("setPassword", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.setPassword(principal.tenant, principal.user, payload.password)).pipe(Effect.orDie),
        ),
      ),
  )

const sessionHandlers = ({ sessions, jq }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "sessions", (handlers) =>
    handlers
      .handle("me", () => currentPrincipal)
      .handle("create", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.create(principal, payload)).pipe(Effect.orDie),
        ),
      )
      .handle("list", ({ query }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.list(principal, query)).pipe(
            Effect.map((list) => ({ sessions: list })),
            Effect.orDie,
          ),
        ),
      )
      .handle("get", ({ params }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.get(principal, params.id)).pipe(only(NotFound)),
        ),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.update(principal, params.id, payload)).pipe(only(NotFound, Forbidden)),
        ),
      )
      .handle("append", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.append(principal, params.id, payload.agent, payload.entries)).pipe(
            only(NotFound, Forbidden),
          ),
        ),
      )
      .handle("entries", ({ params, query }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.entries(principal, params.id, query)).pipe(only(NotFound)),
        ),
      )
      .handle("ndjson", ({ params }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.rawLog(principal, params.id)).pipe(only(NotFound)),
        ),
      )
      .handle("handoff", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.handoff(principal, params.id, payload)).pipe(only(NotFound, Forbidden)),
        ),
      )
      .handle("pickup", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.pickup(principal, params.id, payload)).pipe(only(NotFound, Forbidden)),
        ),
      )
      .handle("findAndPickup", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.findAndPickup(principal, payload)).pipe(only(NotFound)),
        ),
      )
      .handle("query", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(async () => {
            const records = await sessions.records(principal, payload.scope, payload.sessions)
            return { results: await jq.run(payload.filter, records, payload.slurp ?? false) }
          }).pipe(only(InvalidQuery, NotFound)),
        ),
      ),
  )

const adminOnly = Effect.flatMap(currentPrincipal, (principal) =>
  principal.role === "admin"
    ? Effect.succeed(principal)
    : Effect.fail(new Forbidden({ message: "tenant admin role required" })),
)

const userHandlers = ({ directory }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "users", (handlers) =>
    handlers
      .handle("list", () =>
        Effect.flatMap(adminOnly, (principal) =>
          lift(() => directory.listUsers(principal.tenant)).pipe(
            Effect.map((users) => ({ users })),
            Effect.orDie,
          ),
        ),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(adminOnly, (principal) =>
          lift(() =>
            directory.createUser(principal.tenant, payload.user, payload.role ?? "member", payload.agent),
          ).pipe(only(Conflict)),
        ),
      )
      .handle("invite", ({ payload }) =>
        Effect.flatMap(adminOnly, (principal) =>
          lift(() => directory.createInvite(principal.tenant, principal.user, payload)).pipe(Effect.orDie),
        ),
      ),
  )

/** All HTTP routes: the API, /openapi.json, and interactive docs at /docs. */
export const routes = (services: Services) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(CodeLoopsApi, { openapiPath: "/openapi.json" }).pipe(
      Layer.provide([
        systemHandlers(services),
        authHandlers(services),
        sessionHandlers(services),
        accountHandlers(services),
        userHandlers(services),
      ]),
      Layer.provide(authenticationLayer(services)),
    ),
    HttpApiScalar.layer(CodeLoopsApi, { path: "/docs" }),
  ).pipe(Layer.provide(HttpServer.layerServices))

export type Routes = ReturnType<typeof routes>
export { HttpRouter }
