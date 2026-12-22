import type { Principal } from "@codeloops/api"
import { parseAuthorization, SIGNATURE_WINDOW_SECONDS, sameHex, signatureFor } from "@codeloops/api/signing"

import type { Directory } from "./directory.ts"

const DEFAULT_MAX_NONCES = 100_000

/**
 * Nonces seen in the signature window, per signing credential. A nonce is
 * remembered until its timestamp leaves the window, after which the
 * timestamp check rejects it anyway. The cache lives in memory, so requests
 * signed before it was created are rejected: a restart cannot reopen the
 * window for a captured request.
 */
export class NonceCache {
  private readonly seen = new Map<string, number>()
  /** Unix seconds. Signatures older than this are rejected. */
  readonly startedAt: number

  constructor(
    private readonly max = DEFAULT_MAX_NONCES,
    clock: () => number = Date.now,
  ) {
    this.startedAt = Math.floor(clock() / 1000)
  }

  get size(): number {
    return this.seen.size
  }

  /** Record a nonce. ok on first use, replayed on reuse, full when the cache is at capacity. */
  use(credential: string, nonce: string, timestamp: number, now: number): "ok" | "replayed" | "full" {
    const id = `${credential}:${nonce}`
    const expires = this.seen.get(id)
    if (expires !== undefined && expires >= now) {
      return "replayed"
    }
    if (this.seen.size >= this.max) {
      this.prune(now)
      if (this.seen.size >= this.max) {
        return "full"
      }
    }
    this.seen.set(id, timestamp + SIGNATURE_WINDOW_SECONDS)
    return "ok"
  }

  private prune(now: number): void {
    for (const [id, expires] of this.seen) {
      if (expires < now) {
        this.seen.delete(id)
      }
    }
  }
}

export interface SignedRequest {
  readonly method: string
  readonly url: string
  readonly authorization: string
  readonly body: Uint8Array<ArrayBuffer>
}

export type Verified =
  | { readonly ok: true; readonly principal: Principal }
  | { readonly ok: false; readonly reason: string; readonly keyId?: string }

const reject = (reason: string, keyId?: string): Verified => ({
  ok: false,
  reason,
  ...(keyId === undefined ? {} : { keyId }),
})

/**
 * Verify a signed request: header format, freshness, signature, then the
 * nonce. The nonce is only recorded once the signature checks out, so callers
 * without the key cannot fill the cache.
 */
export const verifySigned = async (
  directory: Directory,
  nonces: NonceCache,
  request: SignedRequest,
  clock: () => number = Date.now,
): Promise<Verified> => {
  const parts = parseAuthorization(request.authorization)
  if (parts === undefined) {
    return reject("malformed signature header")
  }
  const now = Math.floor(clock() / 1000)
  if (Math.abs(now - parts.timestamp) > SIGNATURE_WINDOW_SECONDS) {
    return reject(`signature timestamp is outside the ${SIGNATURE_WINDOW_SECONDS}s window; check the client clock`)
  }
  if (parts.timestamp < nonces.startedAt) {
    return reject("signature predates the server start; sign the request again")
  }
  const caller = await directory.signingKey(parts.credential)
  if (caller === undefined) {
    return reject("unknown or revoked API key")
  }
  const keyId = caller.principal.keyId
  const expected = await signatureFor(caller.key, {
    method: request.method,
    url: request.url,
    body: request.body,
    timestamp: parts.timestamp,
    nonce: parts.nonce,
  })
  if (!sameHex(expected, parts.signature)) {
    return reject("signature does not match the request", keyId)
  }
  const used = nonces.use(parts.credential, parts.nonce, parts.timestamp, now)
  if (used === "replayed") {
    return reject("nonce already used; replayed request", keyId)
  }
  if (used === "full") {
    return reject("too many signed requests in the window; retry shortly", keyId)
  }
  return { ok: true, principal: caller.principal }
}
