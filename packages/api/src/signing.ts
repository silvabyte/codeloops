/**
 * Request signing: the API key is a shared secret and never goes on the wire.
 *
 * Every signed request carries one header:
 *
 *   Authorization: CodeLoops-HMAC-SHA256 Credential=<id>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>
 *
 * Key material, all derived from the API key (`cl_...`):
 *
 *   keyHash    = hex(SHA-256(apiKey))                        what the server already stores
 *   credential = hex(HMAC-SHA256(keyHash, CREDENTIAL_LABEL))[0:32]   public lookup id
 *   signingKey = HMAC-SHA256(keyHash, SIGNING_LABEL)          raw 32 bytes
 *
 * The signature is hex(HMAC-SHA256(signingKey, canonical)) where canonical is
 * these lines joined with "\n":
 *
 *   CODELOOPS-HMAC-SHA256
 *   <timestamp>
 *   <nonce>
 *   <METHOD>
 *   <path>           URL pathname as sent
 *   <query>          URL search without the leading "?", or empty
 *   <hex(SHA-256(body))>
 *
 * The server checks the signature, that the timestamp is within
 * SIGNATURE_WINDOW_SECONDS of its clock, and that the nonce was not used
 * before by the same key. Pure Web Crypto, so it runs in Bun and browsers.
 */

export const SIGNATURE_SCHEME = "CodeLoops-HMAC-SHA256"
export const SIGNATURE_WINDOW_SECONDS = 300

const ALGORITHM = "CODELOOPS-HMAC-SHA256"
const CREDENTIAL_LABEL = "codeloops/v1/credential"
const SIGNING_LABEL = "codeloops/v1/signing"
const NONCE = /^[A-Za-z0-9_-]{16,128}$/
const CREDENTIAL = /^[0-9a-f]{32}$/
const SIGNATURE = /^[0-9a-f]{64}$/
const TIMESTAMP = /^[0-9]{1,12}$/

const encoder = new TextEncoder()

const toHex = (bytes: ArrayBuffer): string => {
  let out = ""
  for (const byte of new Uint8Array(bytes)) {
    out += byte.toString(16).padStart(2, "0")
  }
  return out
}

const sha256Hex = async (data: string | Uint8Array<ArrayBuffer>): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? encoder.encode(data) : data))

const hmac = async (key: Uint8Array<ArrayBuffer>, message: string): Promise<ArrayBuffer> => {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return crypto.subtle.sign("HMAC", imported, encoder.encode(message))
}

/** The hash the server stores for an API key. */
export const keyHash = (apiKey: string): Promise<string> => sha256Hex(apiKey)

export interface SigningKey {
  /** Public lookup id sent in the Credential field. Reveals nothing about the key. */
  readonly credential: string
  /** HMAC key for request signatures. Secret. */
  readonly secret: Uint8Array<ArrayBuffer>
}

/** Derive the credential id and signing key from a stored key hash. */
export const signingKeyFromHash = async (hash: string): Promise<SigningKey> => {
  const base = encoder.encode(hash)
  const [credential, secret] = await Promise.all([hmac(base, CREDENTIAL_LABEL), hmac(base, SIGNING_LABEL)])
  return { credential: toHex(credential).slice(0, 32), secret: new Uint8Array(secret) }
}

/** Derive the credential id and signing key from an API key. */
export const signingKey = async (apiKey: string): Promise<SigningKey> => signingKeyFromHash(await keyHash(apiKey))

export interface CanonicalRequest {
  readonly method: string
  /** Absolute request URL. Only the path and query are signed. */
  readonly url: string
  readonly body: Uint8Array<ArrayBuffer>
  readonly timestamp: number
  readonly nonce: string
}

export const canonicalString = async (request: CanonicalRequest): Promise<string> => {
  const url = new URL(request.url)
  return [
    ALGORITHM,
    String(request.timestamp),
    request.nonce,
    request.method.toUpperCase(),
    url.pathname,
    url.search.replace(/^\?/, ""),
    await sha256Hex(request.body),
  ].join("\n")
}

export const signatureFor = async (key: SigningKey, request: CanonicalRequest): Promise<string> =>
  toHex(await hmac(key.secret, await canonicalString(request)))

/** 128 random bits, base64url. */
export const newNonce = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")

export interface SignatureParts {
  readonly credential: string
  readonly timestamp: number
  readonly nonce: string
  readonly signature: string
}

export const formatAuthorization = (parts: SignatureParts): string =>
  `${SIGNATURE_SCHEME} Credential=${parts.credential}, Timestamp=${parts.timestamp}, Nonce=${parts.nonce}, Signature=${parts.signature}`

/** True when an Authorization header uses the signature scheme (scheme names are case-insensitive). */
export const isSignedAuthorization = (header: string | null | undefined): boolean =>
  header !== null &&
  header !== undefined &&
  header.slice(0, SIGNATURE_SCHEME.length + 1).toLowerCase() === `${SIGNATURE_SCHEME.toLowerCase()} `

/** Parse a signed Authorization header. Undefined when anything is missing or malformed. */
export const parseAuthorization = (header: string): SignatureParts | undefined => {
  if (!isSignedAuthorization(header)) {
    return undefined
  }
  const fields = new Map<string, string>()
  for (const part of header.slice(SIGNATURE_SCHEME.length + 1).split(",")) {
    const eq = part.indexOf("=")
    if (eq <= 0) {
      return undefined
    }
    const name = part.slice(0, eq).trim()
    if (fields.has(name)) {
      return undefined
    }
    fields.set(name, part.slice(eq + 1).trim())
  }
  const credential = fields.get("Credential")
  const timestamp = fields.get("Timestamp")
  const nonce = fields.get("Nonce")
  const signature = fields.get("Signature")
  if (
    fields.size !== 4 ||
    credential === undefined ||
    !CREDENTIAL.test(credential) ||
    timestamp === undefined ||
    !TIMESTAMP.test(timestamp) ||
    nonce === undefined ||
    !NONCE.test(nonce) ||
    signature === undefined ||
    !SIGNATURE.test(signature)
  ) {
    return undefined
  }
  return { credential, timestamp: Number(timestamp), nonce, signature }
}

/** Sign a request: returns the Authorization header value. */
export const signRequest = async (
  key: SigningKey,
  request: Omit<CanonicalRequest, "timestamp" | "nonce"> & { readonly timestamp?: number; readonly nonce?: string },
): Promise<string> => {
  const timestamp = request.timestamp ?? Math.floor(Date.now() / 1000)
  const nonce = request.nonce ?? newNonce()
  const signature = await signatureFor(key, { ...request, timestamp, nonce })
  return formatAuthorization({ credential: key.credential, timestamp, nonce, signature })
}

/** Constant time comparison of two hex strings of equal length. */
export const sameHex = (a: string, b: string): boolean => {
  if (a.length !== b.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}
