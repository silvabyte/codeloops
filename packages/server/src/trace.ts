/**
 * Per-request tracing. Every request gets an id: the caller's x-request-id
 * when it is well formed (the CLI sends <trace>.<n>), else a fresh one. The id
 * is echoed in the x-request-id response header and starts every log line for
 * the request, so a CLI run and its server handling grep together.
 *
 * Handlers add fields (tenant, user, session, event) with annotate(); the
 * wrapper writes one http.request line when the response is ready.
 */
import { randomBytes } from "node:crypto"
import * as Effect from "effect/Effect"
import { HttpServerRequest } from "effect/http"

import { type Fields, type Logger, scrub } from "./log.ts"
import { clientAddress } from "./ratelimit.ts"

export const REQUEST_ID_HEADER = "x-request-id"
const VALID_ID = /^[A-Za-z0-9._:-]{1,80}$/
const MAX_ERROR_BODY = 2048

interface Trace {
  readonly id: string
  readonly fields: Record<string, unknown>
}

const traces = new WeakMap<object, Trace>()

export const newRequestId = (): string => `srv-${randomBytes(6).toString("hex")}`

/** Add fields to the current request's log line. A no-op outside a traced request. */
export const annotate = (fields: Fields): Effect.Effect<void> =>
  Effect.flatMap(Effect.serviceOption(HttpServerRequest.HttpServerRequest), (request) =>
    Effect.sync(() => {
      if (request._tag === "Some") {
        const trace = traces.get(request.value.source)
        if (trace !== undefined) {
          Object.assign(trace.fields, fields)
        }
      }
    }),
  )

/** The client's address: Cloudflare's header when relayed by a loopback proxy, else the socket peer. */
const clientIp = (request: Request, peer: string | undefined): string | undefined => clientAddress(request, peer).ip

/** The _tag and message of an error body, scrubbed and bounded. */
const errorDetail = async (response: Response): Promise<Fields> => {
  try {
    const text = (await response.clone().text()).slice(0, MAX_ERROR_BODY)
    const body: unknown = JSON.parse(text)
    if (typeof body !== "object" || body === null) {
      return {}
    }
    const tag = "_tag" in body ? String(body._tag) : undefined
    const message = "message" in body ? scrub(String(body.message)).slice(0, 300) : undefined
    return { error: tag, reason: message }
  } catch {
    return {}
  }
}

export type FetchHandler = (request: Request, peer?: string) => Promise<Response>

/**
 * Wrap a fetch handler with request ids and one structured log line per
 * request. Health checks log at debug unless they fail.
 */
export const traced =
  (handler: FetchHandler, logger: Logger) =>
  async (request: Request, peer?: string): Promise<Response> => {
    const started = performance.now()
    const inbound = request.headers.get(REQUEST_ID_HEADER)
    const id = inbound !== null && VALID_ID.test(inbound) ? inbound : newRequestId()
    const trace: Trace = { id, fields: {} }
    traces.set(request, trace)
    const url = new URL(request.url)
    const base = {
      req: id,
      method: request.method,
      path: url.pathname,
      ...(url.search === "" ? {} : { query: url.search.slice(0, 200) }),
    }
    logger.debug("http.start", {
      ...base,
      ip: clientIp(request, peer),
      ua: request.headers.get("user-agent") ?? undefined,
      cfRay: request.headers.get("cf-ray") ?? undefined,
      bytes: request.headers.get("content-length") ?? undefined,
    })
    let response: Response
    try {
      response = await handler(request, peer)
    } catch (error) {
      logger.error("http.request", {
        ...base,
        status: 500,
        ms: Math.round(performance.now() - started),
        ...trace.fields,
        error: "Unhandled",
        reason: scrub(error instanceof Error ? error.message : String(error)),
        stack: error instanceof Error ? error.stack : undefined,
      })
      response = Response.json({ _tag: "InternalError", message: "internal error", requestId: id }, { status: 500 })
    }
    const status = response.status
    const fields = {
      ...base,
      status,
      ms: Math.round(performance.now() - started),
      ...trace.fields,
      ip: clientIp(request, peer),
      ua: request.headers.get("user-agent") ?? undefined,
      ...(status >= 400 ? await errorDetail(response) : {}),
    }
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : url.pathname === "/health" ? "debug" : "info"
    logger.log(level, "http.request", fields)
    const headers = new Headers(response.headers)
    headers.set(REQUEST_ID_HEADER, id)
    return new Response(response.body, { status, statusText: response.statusText, headers })
  }
