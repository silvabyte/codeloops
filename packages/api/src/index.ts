import * as Context from "effect/Context"
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
  OpenApi,
} from "effect/http-api"
import * as Schema from "effect/Schema"

import { Conflict, Forbidden, InvalidQuery, NotFound, Unauthorized } from "./errors.ts"
import {
  AgentName,
  AppendEntries,
  Appended,
  CreateSession,
  CreateUser,
  EntryPage,
  FindAndPickup,
  HandoffRequest,
  Health,
  IssuedToken,
  Pickup,
  PickupRequest,
  Principal,
  QueryRequest,
  QueryResult,
  Session,
  SessionId,
  SessionList,
  type SessionStatus,
  UpdateSession,
  UserId,
  UserList,
} from "./schema.ts"

export * from "./errors.ts"
export * from "./schema.ts"

export const VERSION = "0.2.0"

/** The authenticated caller, provided to every handler by {@link Authentication}. */
export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()("codeloops/CurrentPrincipal") {}

export class Authentication extends HttpApiMiddleware.Service<Authentication, { provides: CurrentPrincipal }>()(
  "codeloops/Authentication",
  {
    requiredForClient: true,
    security: { bearer: HttpApiSecurity.bearer },
    error: Unauthorized,
  },
) {}

const sessionParams = { id: SessionId }

const SystemGroup = HttpApiGroup.make("system").add(HttpApiEndpoint.get("health", "/health", { success: Health }))

const SessionsGroup = HttpApiGroup.make("sessions")
  .add(
    HttpApiEndpoint.get("me", "/v1/me", { success: Principal }).annotate(
      OpenApi.Description,
      "Who the bearer token belongs to.",
    ),
    HttpApiEndpoint.post("create", "/v1/sessions", {
      payload: CreateSession,
      success: HttpApiSchema.status(201)(Session),
    }).annotate(OpenApi.Description, "Create a session, optionally with its first entries."),
    HttpApiEndpoint.get("list", "/v1/sessions", {
      query: {
        q: Schema.optionalKey(Schema.String),
        project: Schema.optionalKey(Schema.String),
        agent: Schema.optionalKey(AgentName),
        tag: Schema.optionalKey(Schema.String),
        owner: Schema.optionalKey(UserId),
        status: Schema.optionalKey(Schema.Literals(["open", "archived", "all"])),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      },
      success: SessionList,
    }).annotate(
      OpenApi.Description,
      "Find visible sessions, newest first. q matches title, project, summary, tags, agents, handoff notes, and entry text.",
    ),
    HttpApiEndpoint.get("get", "/v1/sessions/:id", { params: sessionParams, success: Session, error: NotFound }),
    HttpApiEndpoint.patch("update", "/v1/sessions/:id", {
      params: sessionParams,
      payload: UpdateSession,
      success: Session,
      error: [NotFound, Forbidden],
    }).annotate(OpenApi.Description, "Update metadata or archive. Appends a registry event; nothing is overwritten."),
    HttpApiEndpoint.post("append", "/v1/sessions/:id/entries", {
      params: sessionParams,
      payload: AppendEntries,
      success: HttpApiSchema.status(201)(Appended),
      error: [NotFound, Forbidden],
    }).annotate(OpenApi.Description, "Append entries to the session log. Entries are immutable."),
    HttpApiEndpoint.get("entries", "/v1/sessions/:id/entries", {
      params: sessionParams,
      query: {
        after: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      },
      success: EntryPage,
      error: NotFound,
    }),
    HttpApiEndpoint.get("ndjson", "/v1/sessions/:id/ndjson", {
      params: sessionParams,
      success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "application/x-ndjson" })),
      error: NotFound,
    }).annotate(OpenApi.Description, "The raw session log, one JSON entry per line."),
    HttpApiEndpoint.post("handoff", "/v1/sessions/:id/handoff", {
      params: sessionParams,
      payload: HandoffRequest,
      success: HttpApiSchema.status(201)(Session),
      error: [NotFound, Forbidden],
    }).annotate(OpenApi.Description, "Leave a handoff note so another agent can continue."),
    HttpApiEndpoint.post("pickup", "/v1/sessions/:id/pickup", {
      params: sessionParams,
      payload: PickupRequest,
      success: Pickup,
      error: [NotFound, Forbidden],
    }).annotate(
      OpenApi.Description,
      "Get the full context to continue a session and record that this agent picked it up.",
    ),
    HttpApiEndpoint.post("findAndPickup", "/v1/pickup", {
      payload: FindAndPickup,
      success: Pickup,
      error: NotFound,
    }).annotate(
      OpenApi.Description,
      'One call for "pick up my XYZ session from Claude": finds the best visible match and picks it up.',
    ),
    HttpApiEndpoint.post("query", "/v1/query", {
      payload: QueryRequest,
      success: QueryResult,
      error: [InvalidQuery, NotFound],
    }).annotate(OpenApi.Description, "Run a jq filter over the NDJSON records the caller can see."),
  )
  .middleware(Authentication)

const UsersGroup = HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.get("list", "/v1/users", { success: UserList, error: Forbidden }),
    HttpApiEndpoint.post("create", "/v1/users", {
      payload: CreateUser,
      success: HttpApiSchema.status(201)(IssuedToken),
      error: [Forbidden, Conflict],
    }).annotate(OpenApi.Description, "Tenant admins add users to their own tenant and receive a token for them."),
  )
  .middleware(Authentication)

export class CodeLoopsApi extends HttpApi.make("codeloops")
  .add(SystemGroup)
  .add(SessionsGroup)
  .add(UsersGroup)
  .annotateMerge(
    OpenApi.annotations({
      title: "CodeLoops",
      version: VERSION,
      description:
        "The session layer for AI agents. Sessions are append-only NDJSON logs scoped by tenant and user. Any agent can save, find, hand off, and pick up a session.",
      license: { name: "MIT", url: "https://opensource.org/licenses/MIT" },
    }),
  ) {}

/** Statuses a list call accepts, including the all pseudo status. */
export type ListStatus = typeof SessionStatus.Type | "all"
