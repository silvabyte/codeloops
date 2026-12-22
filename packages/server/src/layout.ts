import { join, resolve } from "node:path"

import { SESSION_ID, SLUG } from "./ids.ts"

/**
 * On-disk layout. Every file is NDJSON and only ever appended to.
 *
 *   <data>/system/principals.ndjson              tenants, users, sealed API key secrets
 *   <data>/tenants/<tenant>/registry.ndjson      session create/update events
 *   <data>/tenants/<tenant>/sessions/<id>.ndjson one entry per line
 *
 * Tenants are separate directories, so isolation holds on disk as well as in
 * the API. Path segments are validated before they are joined.
 */
export class Layout {
  readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  principals(): string {
    return join(this.root, "system", "principals.ndjson")
  }

  tenantDir(tenant: string): string {
    return join(this.root, "tenants", checkSlug(tenant, "tenant"))
  }

  registry(tenant: string): string {
    return join(this.tenantDir(tenant), "registry.ndjson")
  }

  sessionLog(tenant: string, session: string): string {
    if (!SESSION_ID.test(session)) {
      throw new Error(`invalid session id: ${session}`)
    }
    return join(this.tenantDir(tenant), "sessions", `${session}.ndjson`)
  }
}

export const checkSlug = (value: string, what: string): string => {
  if (!SLUG.test(value)) {
    throw new Error(`invalid ${what}: ${JSON.stringify(value)} (use lowercase letters, digits, ., _, -)`)
  }
  return value
}
