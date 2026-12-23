import {
  Authentication,
  CodeLoopsApi,
  Conflict,
  CurrentPrincipal,
  Forbidden,
  InvalidQuery,
  LINKS,
  NotFound,
  RateLimited,
  type SignupMode,
  Unauthorized,
  VERSION,
} from "@codeloops/api"
import { SIGNATURE_SCHEME } from "@codeloops/api/signing"
import * as Effect from "effect/Effect"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiScalar, OpenApi } from "effect/http-api"
import * as Layer from "effect/Layer"

import { renderApiMarkdown } from "./apidocs.ts"
import type { Directory } from "./directory.ts"
import type { Jq } from "./jq.ts"
import { type Fields, type Logger, scrub } from "./log.ts"
import type { RateLimiter } from "./ratelimit.ts"
import type { SessionStore } from "./sessions.ts"
import { type NonceCache, verifySigned } from "./signing.ts"
import { annotate } from "./trace.ts"

export interface Services {
  readonly directory: Directory
  readonly sessions: SessionStore
  readonly jq: Jq
  /** Who may sign up without an operator. See SignupMode in packages/api. */
  readonly signup: SignupMode
  /** Structured server logs. See log.ts. */
  readonly logger: Logger
  /** Nonces of signed requests in the signature window. */
  readonly nonces: NonceCache
  /** Per-client rate limits applied before routing, or undefined when off. See ratelimit.ts. */
  readonly limiter: RateLimiter | undefined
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
      if (isDomainError(result.error)) {
        return Effect.fail(result.error)
      }
      const error = result.error
      return Effect.andThen(
        annotate({
          defect: scrub(error instanceof Error ? error.message : String(error)),
          stack: error instanceof Error ? error.stack : undefined,
        }),
        Effect.die(error),
      )
    },
  )

/** Record what a request did on its log line: an operation name (op=) plus safe fields. */
const event =
  (name: string, fields: Fields = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.andThen(annotate({ op: name, ...fields }), effect)

/** Add fields derived from a successful result. */
const noting =
  <A>(fields: (value: A) => Fields) =>
  <E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.tap(effect, (value) => annotate(fields(value)))

const issued = (token: { tenant: string; user: string; role: string; keyId: string; agent?: string }): Fields => ({
  tenant: token.tenant,
  user: token.user,
  role: token.role,
  keyId: token.keyId,
  agent: token.agent,
})

const sessionFields = (session: { id: string; entryCount: number }): Fields => ({
  session: session.id,
  entries: session.entryCount,
})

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

/**
 * Every authenticated request must be signed (see packages/api/src/signing.ts).
 * There is no other way in: a missing, bearer, or malformed Authorization
 * header is 401, and so is a stale, replayed, or tampered signature.
 */
const authenticationLayer = ({ directory, nonces }: Services) =>
  Layer.succeed(
    Authentication,
    Authentication.of({
      signed: (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const source = request.source
          const body = yield* Effect.result(request.arrayBuffer)
          if (!(source instanceof Request) || body._tag === "Failure") {
            yield* annotate({ auth: "rejected" })
            return yield* new Unauthorized({ message: "could not read the request" })
          }
          const verified = yield* Effect.promise(() =>
            verifySigned(directory, nonces, {
              method: request.method,
              url: source.url,
              authorization: request.headers.authorization ?? "",
              body: new Uint8Array(body.success),
            }),
          )
          if (!verified.ok) {
            // The request log records the message as reason. Only the public key id is logged.
            yield* annotate({ auth: "rejected", keyId: verified.keyId })
            return yield* new Unauthorized({
              message: `${verified.reason}. Requests must be signed with an API key (${SIGNATURE_SCHEME}).`,
            })
          }
          const caller = verified.principal
          yield* annotate({
            tenant: caller.tenant,
            user: caller.user,
            role: caller.role,
            agent: caller.agent,
            keyId: caller.keyId,
          })
          return yield* Effect.provideService(httpEffect, CurrentPrincipal, caller)
        }),
    }),
  )

const systemHandlers = ({ signup }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "system", (handlers) =>
    handlers
      .handle("index", () =>
        Effect.succeed({
          name: "CodeLoops",
          description: "The session layer for your AI agents.",
          version: VERSION,
          signup,
          links: {
            docs: "/docs",
            docsMarkdown: "/docs.md",
            openapi: "/openapi.json",
            health: "/health",
            signing: LINKS.signing,
            llms: LINKS.llms,
            source: LINKS.source,
          },
        }),
      )
      .handle("health", () => Effect.succeed({ ok: true, version: VERSION, signup })),
  )

const authHandlers = ({ directory, signup }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "auth", (handlers) =>
    handlers
      .handle("signup", ({ payload }) =>
        lift(() => directory.signup(signup, payload)).pipe(
          only(Forbidden, Conflict),
          noting((token) => issued(token)),
          event("auth.signup", {
            tenant: payload.tenant,
            user: payload.user,
            agent: payload.agent,
            mode: signup,
            via: payload.invite === undefined ? "open" : "invite",
            passwordSet: payload.password !== undefined,
          }),
        ),
      )
      .handle("login", ({ payload }) =>
        lift(() => directory.login(payload.tenant, payload.user, payload.password, payload.agent)).pipe(
          only(Unauthorized, RateLimited),
          noting((token) => issued(token)),
          event("auth.login", { tenant: payload.tenant, user: payload.user, agent: payload.agent }),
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
            noting(({ keys }) => ({ count: keys.length })),
            event("account.keys"),
          ),
        ),
      )
      .handle("createKey", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.issueToken(principal.tenant, principal.user, payload.agent)).pipe(
            Effect.orDie,
            noting((key) => ({ newKeyId: key.keyId, newKeyAgent: key.agent })),
            event("account.createKey"),
          ),
        ),
      )
      .handle("revokeKey", ({ params }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.revokeKey(principal, params.id)).pipe(
            only(NotFound),
            event("account.revokeKey", { revokedKeyId: params.id }),
          ),
        ),
      )
      .handle("setPassword", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => directory.setPassword(principal.tenant, principal.user, payload.password)).pipe(
            Effect.orDie,
            event("account.setPassword"),
          ),
        ),
      ),
  )

const sessionHandlers = ({ sessions, jq }: Services) =>
  HttpApiBuilder.group(CodeLoopsApi, "sessions", (handlers) =>
    handlers
      .handle("me", () => currentPrincipal.pipe(event("account.me")))
      .handle("create", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.create(principal, payload)).pipe(
            Effect.orDie,
            noting((session) => sessionFields(session)),
            event("session.create", { project: payload.project, actor: payload.agent }),
          ),
        ),
      )
      .handle("list", ({ query }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.list(principal, query)).pipe(
            Effect.map((list) => ({ sessions: list })),
            Effect.orDie,
            noting(({ sessions: list }) => ({ count: list.length })),
            event("session.list", { project: query.project, from: query.agent }),
          ),
        ),
      )
      .handle("get", ({ params }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.get(principal, params.id)).pipe(
            only(NotFound),
            event("session.get", { session: params.id }),
          ),
        ),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.update(principal, params.id, payload)).pipe(
            only(NotFound, Forbidden),
            event("session.update", { session: params.id, status: payload.status, visibility: payload.visibility }),
          ),
        ),
      )
      .handle("append", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.append(principal, params.id, payload.agent, payload.entries)).pipe(
            only(NotFound, Forbidden),
            noting((result) => ({ entries: result.session.entryCount })),
            event("session.append", { session: params.id, actor: payload.agent, added: payload.entries.length }),
          ),
        ),
      )
      .handle("entries", ({ params, query }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.entries(principal, params.id, query)).pipe(
            only(NotFound),
            noting((page) => ({ returned: page.entries.length })),
            event("session.entries", { session: params.id }),
          ),
        ),
      )
      .handle("ndjson", ({ params }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.rawLog(principal, params.id)).pipe(
            only(NotFound),
            event("session.export", { session: params.id }),
          ),
        ),
      )
      .handle("handoff", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.handoff(principal, params.id, payload)).pipe(
            only(NotFound, Forbidden),
            event("session.handoff", { session: params.id, actor: payload.agent, to: payload.to ?? "any" }),
          ),
        ),
      )
      .handle("pickup", ({ params, payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.pickup(principal, params.id, payload)).pipe(
            only(NotFound, Forbidden),
            noting((pickup) => ({ entries: pickup.session.entryCount, handoffFrom: pickup.session.handoff?.from })),
            event("session.pickup", { session: params.id, actor: payload.agent }),
          ),
        ),
      )
      .handle("findAndPickup", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(() => sessions.findAndPickup(principal, payload)).pipe(
            only(NotFound),
            noting((pickup) => ({
              session: pickup.session.id,
              entries: pickup.session.entryCount,
              candidates: pickup.candidates.length,
              handoffFrom: pickup.session.handoff?.from,
            })),
            event("session.findAndPickup", {
              actor: payload.agent,
              hasQuery: payload.query !== undefined,
              project: payload.project,
              from: payload.from,
            }),
          ),
        ),
      )
      .handle("query", ({ payload }) =>
        Effect.flatMap(currentPrincipal, (principal) =>
          lift(async () => {
            const records = await sessions.records(principal, payload.scope, payload.sessions)
            return { results: await jq.run(payload.filter, records, payload.slurp ?? false) }
          }).pipe(
            only(InvalidQuery, NotFound),
            noting(({ results }) => ({ results: results.length })),
            event("session.query", { scope: payload.scope, sessions: payload.sessions?.length, slurp: payload.slurp }),
          ),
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
            event("users.list"),
          ),
        ),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(adminOnly, (principal) =>
          lift(() =>
            directory.createUser(principal.tenant, payload.user, payload.role ?? "member", payload.agent),
          ).pipe(
            only(Conflict),
            noting((key) => ({ newKeyId: key.keyId })),
            event("users.create", { newUser: payload.user, newRole: payload.role ?? "member" }),
          ),
        ),
      )
      .handle("invite", ({ payload }) =>
        Effect.flatMap(adminOnly, (principal) =>
          lift(() => directory.createInvite(principal.tenant, principal.user, payload)).pipe(
            Effect.orDie,
            noting((invite) => ({ inviteExpiresAt: invite.expiresAt })),
            event("users.invite", { forUser: payload.user, newRole: payload.role ?? "member" }),
          ),
        ),
      ),
  )

/** Scalar pinned to the version Effect bundles, loaded from jsDelivr so /docs stays a few KB. */
export const SCALAR_VERSION = "1.81.0"

/**
 * Scalar settings for /docs. Scalar renders the custom CodeLoops-Ed25519 HTTP
 * scheme as Basic auth in its generated snippets and request runner, and it
 * cannot sign in the browser. So /docs shows only the spec's x-codeSamples
 * (curl signed with `codeloops sign`) and no Test Request button.
 * hiddenClients is a Scalar option that Effect's ScalarConfig type omits.
 */
export const SCALAR_CONFIG: HttpApiScalar.ScalarConfig & { readonly hiddenClients: true } = {
  hiddenClients: true,
  hideTestRequestButton: true,
  authentication: { preferredSecurityScheme: "signed" },
}

/** /docs.md: the whole API as compact markdown, rendered once. */
const markdownDocs = HttpRouter.use((router) => {
  let body: string | undefined
  return router.add("GET", "/docs.md", () => {
    body ??= renderApiMarkdown(OpenApi.fromApi(CodeLoopsApi))
    return Effect.succeed(
      HttpServerResponse.text(body, {
        contentType: "text/markdown; charset=utf-8",
        headers: { "cache-control": "public, max-age=300" },
      }),
    )
  })
})

/** All HTTP routes: the API and its index at /, /openapi.json, interactive docs at /docs, and /docs.md. */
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
    HttpApiScalar.layerCdn(CodeLoopsApi, { path: "/docs", version: SCALAR_VERSION, scalar: SCALAR_CONFIG }),
    markdownDocs,
  ).pipe(Layer.provide(HttpServer.layerServices))
