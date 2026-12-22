/**
 * CodeLoops TypeScript client.
 *
 * Everything under ./generated is produced from openapi/openapi.json by
 * `bun run gen` (@hey-api/openapi-ts). This file only adds a small,
 * friendlier facade: one configured client, methods that return data or
 * throw a {@link CodeLoopsError}.
 */
import { parseApiKey, type SigningKey, signRequest } from "@codeloops/api/signing"

import { createClient, createConfig } from "./generated/client/index.ts"
import * as sdk from "./generated/sdk.gen.ts"
import type {
  AppendEntries,
  CreateInvite,
  CreateKey,
  CreateSession,
  CreateUser,
  FindAndPickup,
  HandoffRequest,
  Login,
  PickupRequest,
  QueryRequest,
  SessionsListData,
  Signup,
  UpdateSession,
} from "./generated/types.gen.ts"

export * as sdk from "./generated/sdk.gen.ts"
export type * from "./generated/types.gen.ts"

export class CodeLoopsError extends Error {
  readonly status: number
  readonly tag: string | undefined

  constructor(status: number, body: unknown) {
    const tag = typeof body === "object" && body !== null && "_tag" in body ? String(body._tag) : undefined
    const detail =
      typeof body === "object" && body !== null && "message" in body ? String(body.message) : JSON.stringify(body)
    super(`${tag ?? "HTTP"} ${status}: ${detail ?? "no details"}`)
    this.name = "CodeLoopsError"
    this.status = status
    this.tag = tag
  }
}

export interface ClientOptions {
  readonly baseUrl: string
  /**
   * API key (`cl_...`). Every request is signed with it and a fresh nonce; the
   * key itself never goes on the wire. signup and login work without one.
   */
  readonly token?: string
  /** Swap the transport, for example to call an in-process handler in tests. */
  readonly fetch?: typeof fetch
}

interface Result<T> {
  readonly data?: T
  readonly error?: unknown
  readonly response?: Response
}

const unwrap = async <T>(pending: Promise<Result<T>>): Promise<T> => {
  const { data, error, response } = await pending
  if (response === undefined || !response.ok || error !== undefined) {
    throw new CodeLoopsError(response?.status ?? 0, error)
  }
  return data as T
}

type ListWire = NonNullable<SessionsListData["query"]>

/** List filters. limit is a number here and a string on the wire. */
export type ListQuery = Omit<ListWire, "limit"> & { readonly limit?: number }

const numbers = <T extends Record<string, unknown>>(
  query: T,
): { [K in keyof T]: T[K] extends number | undefined ? string : T[K] } =>
  Object.fromEntries(
    Object.entries(query)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, typeof value === "number" ? String(value) : value]),
  ) as { [K in keyof T]: T[K] extends number | undefined ? string : T[K] }

/** Sign every request with the key and a fresh nonce. */
const signer =
  (key: SigningKey) =>
  async (request: Request): Promise<Request> => {
    const body = new Uint8Array(await request.clone().arrayBuffer())
    const authorization = await signRequest(key, { method: request.method, url: request.url, body })
    const signed = new Request(request)
    signed.headers.set("authorization", authorization)
    return signed
  }

/**
 * The API key's signing key. Throws a CodeLoopsError for strings that are not
 * CodeLoops API keys, such as keys issued before request signing.
 */
export const signingKeyFor = (token: string): SigningKey => {
  const key = parseApiKey(token)
  if (key === undefined) {
    throw new CodeLoopsError(401, {
      _tag: "Unauthorized",
      message: "not a CodeLoops API key (cl_<id>_<private key>); keys issued before Ed25519 signing must be replaced",
    })
  }
  return key
}

export const createCodeLoopsClient = (options: ClientOptions) => {
  const client = createClient(
    createConfig({
      baseUrl: options.baseUrl.replace(/\/+$/, ""),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    }),
  )
  if (options.token !== undefined) {
    client.interceptors.request.use(signer(signingKeyFor(options.token)))
  }
  return {
    client,
    health: () => unwrap(sdk.systemHealth({ client })),
    signup: (body: Signup) => unwrap(sdk.authSignup({ client, body })),
    login: (body: Login) => unwrap(sdk.authLogin({ client, body })),
    me: () => unwrap(sdk.sessionsMe({ client })),
    create: (body: CreateSession) => unwrap(sdk.sessionsCreate({ client, body })),
    list: (query: ListQuery = {}) => unwrap(sdk.sessionsList({ client, query: numbers(query) })),
    get: (id: string) => unwrap(sdk.sessionsGet({ client, path: { id } })),
    update: (id: string, body: UpdateSession) => unwrap(sdk.sessionsUpdate({ client, path: { id }, body })),
    append: (id: string, body: AppendEntries) => unwrap(sdk.sessionsAppend({ client, path: { id }, body })),
    entries: (id: string, query: { after?: number; limit?: number } = {}) =>
      unwrap(sdk.sessionsEntries({ client, path: { id }, query: numbers(query) })),
    ndjson: (id: string) => unwrap(sdk.sessionsNdjson({ client, path: { id }, parseAs: "text" })),
    handoff: (id: string, body: HandoffRequest) => unwrap(sdk.sessionsHandoff({ client, path: { id }, body })),
    pickup: (id: string, body: PickupRequest) => unwrap(sdk.sessionsPickup({ client, path: { id }, body })),
    findAndPickup: (body: FindAndPickup) => unwrap(sdk.sessionsFindAndPickup({ client, body })),
    query: (body: QueryRequest) => unwrap(sdk.sessionsQuery({ client, body })),
    listUsers: () => unwrap(sdk.usersList({ client })),
    createUser: (body: CreateUser) => unwrap(sdk.usersCreate({ client, body })),
    invite: (body: CreateInvite = {}) => unwrap(sdk.usersInvite({ client, body })),
    keys: () => unwrap(sdk.accountKeys({ client })),
    createKey: (body: CreateKey = {}) => unwrap(sdk.accountCreateKey({ client, body })),
    revokeKey: (id: string) => unwrap(sdk.accountRevokeKey({ client, path: { id } })),
    setPassword: async (password: string): Promise<void> => {
      await unwrap(sdk.accountSetPassword({ client, body: { password } }))
    },
  }
}

export type CodeLoopsClient = ReturnType<typeof createCodeLoopsClient>
