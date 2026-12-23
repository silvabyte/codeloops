import * as Schema from "effect/Schema"

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  {
    httpApiStatus: 401,
    description:
      "Not authenticated. On signed endpoints: a missing, malformed, stale, replayed, or badly signed request, or an unknown or revoked API key. On login: a wrong tenant, user, or password.",
  },
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/**
 * Also returned for sessions in other tenants or private sessions of other
 * users, so callers cannot probe for ids they are not allowed to see.
 */
export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class Conflict extends Schema.TaggedError<Conflict>()(
  "Conflict",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class InvalidQuery extends Schema.TaggedError<InvalidQuery>()(
  "InvalidQuery",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/**
 * Too many requests: failed logins for one user, or a client over a rate
 * limit. Client limits come with a Retry-After header in seconds.
 */
export class RateLimited extends Schema.TaggedError<RateLimited>()(
  "RateLimited",
  { message: Schema.String },
  { httpApiStatus: 429 },
) {}
