import type { Principal } from "@codeloops/api"
import { parseAuthorization, SIGNATURE_WINDOW_SECONDS, verifySignature } from "@codeloops/api/signing"

import type { Directory } from "./directory.ts"

/** Nonces one key may have live in the window: about 33 requests a second, sustained. */
const DEFAULT_MAX_PER_KEY = 10_000

/**
 * Nonces seen in the signature window, per key. A nonce is remembered until
 * its timestamp leaves the window, after which the timestamp check rejects
 * it anyway. Each key has its own budget, so one busy key cannot crowd out
 * the others. The cache lives in memory, so requests signed before it was
 * created are rejected: a restart cannot reopen the window for a captured
 * request.
 */
export class NonceCache {
  private readonly seen = new Map<string, Map<string, number>>()
  /** Unix seconds. Signatures older than this are rejected. */
  readonly startedAt: number

  constructor(
    private readonly maxPerKey = DEFAULT_MAX_PER_KEY,
    clock: () => number = Date.now,
  ) {
    this.startedAt = Math.floor(clock() / 1000)
  }

  /** Live nonces across all keys. */
  get size(): number {
    let total = 0
    for (const nonces of this.seen.values()) {
      total += nonces.size
    }
    return total
  }

  /** Record a nonce. ok on first use, replayed on reuse, full when the key is at its budget. */
  use(keyId: string, nonce: string, timestamp: number, now: number): "ok" | "replayed" | "full" {
    let nonces = this.seen.get(keyId)
    if (nonces === undefined) {
      this.prune(now)
      nonces = new Map()
      this.seen.set(keyId, nonces)
    }
    const expires = nonces.get(nonce)
    if (expires !== undefined && expires >= now) {
      return "replayed"
    }
    if (nonces.size >= this.maxPerKey) {
      expire(nonces, now)
      if (nonces.size >= this.maxPerKey) {
        return "full"
      }
    }
    nonces.set(nonce, timestamp + SIGNATURE_WINDOW_SECONDS)
    return "ok"
  }

  /** Drop expired nonces and keys left with none. */
  private prune(now: number): void {
    for (const [keyId, nonces] of this.seen) {
      expire(nonces, now)
      if (nonces.size === 0) {
        this.seen.delete(keyId)
      }
    }
  }
}

const expire = (nonces: Map<string, number>, now: number): void => {
  for (const [nonce, expires] of nonces) {
    if (expires < now) {
      nonces.delete(nonce)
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
 * Verify a signed request: header format, freshness, key, signature (against
 * the key's public key), then
 * the nonce. The nonce is only recorded once the signature checks out, so
 * callers without the key cannot fill the cache.
 */
export const verifySigned = async (
  directory: Directory,
  nonces: NonceCache,
  request: SignedRequest,
  clock: () => number = Date.now,
): Promise<Verified> => {
  if (request.authorization === "") {
    return reject("missing request signature")
  }
  const parts = parseAuthorization(request.authorization)
  if (parts === undefined) {
    return reject("malformed or unsupported Authorization header")
  }
  const now = Math.floor(clock() / 1000)
  if (Math.abs(now - parts.timestamp) > SIGNATURE_WINDOW_SECONDS) {
    return reject(`timestamp is outside the ${SIGNATURE_WINDOW_SECONDS}s window; check the client clock`)
  }
  if (parts.timestamp < nonces.startedAt) {
    return reject("signed before the server started; sign the request again")
  }
  const caller = await directory.signingKey(parts.credential)
  if (caller === undefined) {
    return reject(
      "unknown or revoked API key (keys from before Ed25519 signing count as unknown); get a new one with codeloops connect or codeloops login",
      parts.credential,
    )
  }
  const valid = await verifySignature(
    caller.publicKey,
    parts.credential,
    {
      method: request.method,
      url: request.url,
      body: request.body,
      timestamp: parts.timestamp,
      nonce: parts.nonce,
    },
    parts.signature,
  )
  if (!valid) {
    return reject("signature does not match the request", parts.credential)
  }
  const used = nonces.use(parts.credential, parts.nonce, parts.timestamp, now)
  if (used === "replayed") {
    return reject("nonce already used; replayed request", parts.credential)
  }
  if (used === "full") {
    return reject("too many signed requests for this key in the window; retry shortly", parts.credential)
  }
  return { ok: true, principal: caller.principal }
}
