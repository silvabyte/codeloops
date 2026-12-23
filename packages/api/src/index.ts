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

import { Conflict, Forbidden, InvalidQuery, NotFound, RateLimited, Unauthorized } from "./errors.ts"
import {
  AgentName,
  ApiIndex,
  ApiKey,
  AppendEntries,
  Appended,
  CreateInvite,
  CreateKey,
  CreateSession,
  CreateUser,
  EntryPage,
  FindAndPickup,
  HandoffRequest,
  Health,
  Invite,
  IssuedToken,
  KeyId,
  KeyList,
  Login,
  Pickup,
  PickupRequest,
  Principal,
  QueryRequest,
  QueryResult,
  Session,
  SessionId,
  SessionList,
  type SessionStatus,
  SetPassword,
  Signup,
  UpdateSession,
  UserId,
  UserList,
} from "./schema.ts"

import { SIGNATURE_SCHEME, SIGNATURE_WINDOW_SECONDS } from "./signing.ts"

export * from "./errors.ts"
export * from "./schema.ts"

export const VERSION = "0.2.0"

/** Where people and agents read about CodeLoops. Used in the spec and the API index. */
export const LINKS = {
  site: "https://codeloops.ai",
  llms: "https://codeloops.ai/llms.txt",
  signing: "https://codeloops.ai/signing.md",
  source: "https://github.com/silvabyte/codeloops",
} as const

/** The authenticated caller, provided to every handler by {@link Authentication}. */
export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()("codeloops/CurrentPrincipal") {}

export class Authentication extends HttpApiMiddleware.Service<Authentication, { provides: CurrentPrincipal }>()(
  "codeloops/Authentication",
  {
    requiredForClient: true,
    security: {
      signed: HttpApiSecurity.http({ scheme: SIGNATURE_SCHEME }).pipe(
        HttpApiSecurity.annotate(
          OpenApi.Description,
          `Every request is signed with the API key, which never goes on the wire. An API key is \`cl_<id>_<private key>\`: key id \`tok_<id>\`, and a 32 byte Ed25519 private key (RFC 8032 seed), base64url. The server stores only the public key. Send \`Authorization: ${SIGNATURE_SCHEME} Credential=<key id>, Timestamp=<unix seconds>, Nonce=<16-128 base64url chars>, Signature=<hex>\`, where Signature is the hex of the 64 byte Ed25519 signature of canonical, and canonical joins with newlines: CODELOOPS-ED25519, key id, timestamp, nonce, METHOD, path, query without "?", hex(SHA-256(body)). Timestamps must be within ${SIGNATURE_WINDOW_SECONDS} seconds of the server clock, and each nonce is accepted once per key. \`codeloops sign\` prints the header, and scripts/sign-request.sh signs with openssl. Signing guide with a test vector: ${LINKS.signing}. Reference implementation: packages/api/src/signing.ts.`,
        ),
      ),
    },
    error: Unauthorized,
  },
) {}

const sessionParams = { id: SessionId }

const SystemGroup = HttpApiGroup.make("system").add(
  HttpApiEndpoint.get("index", "/", { success: ApiIndex })
    .annotate(OpenApi.Summary, "API index")
    .annotate(
      OpenApi.Description,
      "What this server is, its version, and links to the docs, spec, and signing guide. No auth.",
    ),
  HttpApiEndpoint.get("health", "/health", { success: Health }).annotate(OpenApi.Summary, "Health and signup mode"),
)

const AuthGroup = HttpApiGroup.make("auth").add(
  HttpApiEndpoint.post("signup", "/v1/signup", {
    payload: Signup,
    success: HttpApiSchema.status(201)(IssuedToken),
    error: [Forbidden, Conflict, RateLimited],
  })
    .annotate(OpenApi.Summary, "Sign up")
    .annotate(
      OpenApi.Description,
      "Create an account and get an API key. No auth. Without invite, creates a new tenant and makes you its admin (servers in open signup mode only); this needs a password, and example names such as acme, demo, and test are reserved. With an invite code, joins the tenant that issued it. Rate limited per client address; a 429 carries Retry-After.",
    ),
  HttpApiEndpoint.post("login", "/v1/login", {
    payload: Login,
    success: IssuedToken,
    error: [Unauthorized, RateLimited],
  })
    .annotate(OpenApi.Summary, "Log in with a password")
    .annotate(OpenApi.Description, "Exchange tenant, user, and password for a new API key. No auth."),
)

const SessionsGroup = HttpApiGroup.make("sessions")
  .add(
    HttpApiEndpoint.get("me", "/v1/me", { success: Principal })
      .annotate(OpenApi.Summary, "Who am I")
      .annotate(OpenApi.Description, "Who the API key belongs to."),
    HttpApiEndpoint.post("create", "/v1/sessions", {
      payload: CreateSession,
      success: HttpApiSchema.status(201)(Session),
    })
      .annotate(OpenApi.Summary, "Save a session")
      .annotate(OpenApi.Description, "Create a session, optionally with its first entries."),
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
    })
      .annotate(OpenApi.Summary, "Find sessions")
      .annotate(
        OpenApi.Description,
        "Find visible sessions, newest first. q matches title, project, summary, tags, agents, handoff notes, and entry text.",
      ),
    HttpApiEndpoint.get("get", "/v1/sessions/:id", {
      params: sessionParams,
      success: Session,
      error: NotFound,
    }).annotate(OpenApi.Summary, "Get a session"),
    HttpApiEndpoint.patch("update", "/v1/sessions/:id", {
      params: sessionParams,
      payload: UpdateSession,
      success: Session,
      error: [NotFound, Forbidden],
    })
      .annotate(OpenApi.Summary, "Update or archive a session")
      .annotate(OpenApi.Description, "Update metadata or archive. Appends a registry event; nothing is overwritten."),
    HttpApiEndpoint.post("append", "/v1/sessions/:id/entries", {
      params: sessionParams,
      payload: AppendEntries,
      success: HttpApiSchema.status(201)(Appended),
      error: [NotFound, Forbidden],
    })
      .annotate(OpenApi.Summary, "Append entries")
      .annotate(OpenApi.Description, "Append entries to the session log. Entries are immutable."),
    HttpApiEndpoint.get("entries", "/v1/sessions/:id/entries", {
      params: sessionParams,
      query: {
        after: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      },
      success: EntryPage,
      error: NotFound,
    }).annotate(OpenApi.Summary, "Page through entries"),
    HttpApiEndpoint.get("ndjson", "/v1/sessions/:id/ndjson", {
      params: sessionParams,
      success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "application/x-ndjson" })),
      error: NotFound,
    })
      .annotate(OpenApi.Summary, "Export raw NDJSON")
      .annotate(OpenApi.Description, "The raw session log, one JSON entry per line."),
    HttpApiEndpoint.post("handoff", "/v1/sessions/:id/handoff", {
      params: sessionParams,
      payload: HandoffRequest,
      success: HttpApiSchema.status(201)(Session),
      error: [NotFound, Forbidden],
    })
      .annotate(OpenApi.Summary, "Hand off")
      .annotate(OpenApi.Description, "Leave a handoff note so another agent can continue."),
    HttpApiEndpoint.post("pickup", "/v1/sessions/:id/pickup", {
      params: sessionParams,
      payload: PickupRequest,
      success: Pickup,
      error: [NotFound, Forbidden],
    })
      .annotate(OpenApi.Summary, "Pick up a session")
      .annotate(
        OpenApi.Description,
        "Get the full context to continue a session and record that this agent picked it up.",
      ),
    HttpApiEndpoint.post("findAndPickup", "/v1/pickup", {
      payload: FindAndPickup,
      success: Pickup,
      error: NotFound,
    })
      .annotate(OpenApi.Summary, "Find and pick up")
      .annotate(
        OpenApi.Description,
        'One call for "pick up my XYZ session from Claude": finds the best visible match and picks it up.',
      ),
    HttpApiEndpoint.post("query", "/v1/query", {
      payload: QueryRequest,
      success: QueryResult,
      error: [InvalidQuery, NotFound],
    })
      .annotate(OpenApi.Summary, "Run a jq query")
      .annotate(OpenApi.Description, "Run a jq filter over the NDJSON records the caller can see."),
  )
  .middleware(Authentication)

const UsersGroup = HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.get("list", "/v1/users", { success: UserList, error: Forbidden }).annotate(
      OpenApi.Summary,
      "List users",
    ),
    HttpApiEndpoint.post("create", "/v1/users", {
      payload: CreateUser,
      success: HttpApiSchema.status(201)(IssuedToken),
      error: [Forbidden, Conflict],
    })
      .annotate(OpenApi.Summary, "Add a user")
      .annotate(OpenApi.Description, "Tenant admins add users to their own tenant and receive an API key for them."),
    HttpApiEndpoint.post("invite", "/v1/invites", {
      payload: CreateInvite,
      success: HttpApiSchema.status(201)(Invite),
      error: Forbidden,
    })
      .annotate(OpenApi.Summary, "Create an invite")
      .annotate(
        OpenApi.Description,
        "Tenant admins create a single-use invite code. Anyone holding it can sign up into this tenant.",
      ),
  )
  .middleware(Authentication)

const AccountGroup = HttpApiGroup.make("account")
  .add(
    HttpApiEndpoint.get("keys", "/v1/keys", { success: KeyList })
      .annotate(OpenApi.Summary, "List API keys")
      .annotate(OpenApi.Description, "Active API keys: your own, or every key in the tenant for tenant admins."),
    HttpApiEndpoint.post("createKey", "/v1/keys", {
      payload: CreateKey,
      success: HttpApiSchema.status(201)(IssuedToken),
    })
      .annotate(OpenApi.Summary, "Issue an API key")
      .annotate(OpenApi.Description, "Issue another API key for yourself, for example one per agent."),
    HttpApiEndpoint.post("revokeKey", "/v1/keys/:id/revoke", {
      params: { id: KeyId },
      success: ApiKey,
      error: NotFound,
    })
      .annotate(OpenApi.Summary, "Revoke an API key")
      .annotate(
        OpenApi.Description,
        "Revoke an API key. Members revoke their own keys; tenant admins revoke any key in the tenant.",
      ),
    HttpApiEndpoint.post("setPassword", "/v1/me/password", {
      payload: SetPassword,
      success: HttpApiSchema.NoContent,
    })
      .annotate(OpenApi.Summary, "Set your password")
      .annotate(OpenApi.Description, "Set or change your password, so you can log in from a new machine."),
  )
  .middleware(Authentication)

export class CodeLoopsApi extends HttpApi.make("codeloops")
  .add(SystemGroup)
  .add(AuthGroup)
  .add(SessionsGroup)
  .add(AccountGroup)
  .add(UsersGroup)
  .annotateMerge(
    OpenApi.annotations({
      title: "CodeLoops",
      version: VERSION,
      description: `The session layer for AI agents. Sessions are append-only NDJSON logs scoped by tenant and user. Any agent can save, find, hand off, and pick up a session. Every endpoint is rate limited per client address and may answer 429 RateLimited with a Retry-After header. Agents: start with ${LINKS.llms}. A compact text version of this reference is at /docs.md.`,
      license: { name: "MIT", url: "https://opensource.org/licenses/MIT" },
      summary: "The session layer for your AI agents.",
      servers: [
        { url: "https://api.codeloops.ai", description: "Hosted CodeLoops" },
        { url: "http://127.0.0.1:4777", description: "Local `codeloops serve`" },
      ],
    }),
  ) {}

/** Statuses a list call accepts, including the all pseudo status. */
export type ListStatus = typeof SessionStatus.Type | "all"
