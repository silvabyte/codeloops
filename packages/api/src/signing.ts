/**
 * Request signing. Every authenticated request is signed with the API key,
 * which never goes on the wire after it is issued.
 *
 * An API key is `cl_<id>_<secret>`: <id> is the 24 character suffix of the
 * key id (`tok_<id>`), and <secret> is 32 random bytes, base64url. The key id
 * is public; the secret is the HMAC key shared with the server.
 *
 * Every signed request carries one header:
 *
 *   Authorization: CodeLoops-HMAC-SHA256 Credential=<key id>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>
 *
 * Signature is hex(HMAC-SHA256(secret, canonical)), where canonical is these
 * lines joined with "\n":
 *
 *   CODELOOPS-HMAC-SHA256
 *   <key id>
 *   <timestamp>
 *   <nonce>
 *   <METHOD>
 *   <path>           URL pathname as sent
 *   <query>          URL search without the leading "?", or empty
 *   <hex(SHA-256(body))>
 *
 * The server checks that the timestamp is within SIGNATURE_WINDOW_SECONDS of
 * its clock, that the signature matches, and that the key has not used the
 * nonce before. Pure Web Crypto, so it runs in Bun and browsers.
 */

export const SIGNATURE_SCHEME = "CodeLoops-HMAC-SHA256"
export const SIGNATURE_WINDOW_SECONDS = 300

const ALGORITHM = "CODELOOPS-HMAC-SHA256"
const API_KEY = /^cl_([0-9a-z]{24})_([A-Za-z0-9_-]{43})$/
const CREDENTIAL = /^tok_[0-9a-z]{24}$/
const NONCE = /^[A-Za-z0-9_-]{16,128}$/
const SIGNATURE = /^[0-9a-f]{64}$/
const TIMESTAMP = /^[0-9]{1,12}$/
const SECRET_BYTES = 32

const encoder = new TextEncoder()

const toHex = (bytes: ArrayBuffer): string => {
  let out = ""
  for (const byte of new Uint8Array(bytes)) {
    out += byte.toString(16).padStart(2, "0")
  }
  return out
}

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")

const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0))

const sha256Hex = async (data: Uint8Array<ArrayBuffer>): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", data))

/** An API key split into its public id and its secret. */
export interface SigningKey {
  /** Key id (`tok_...`), sent as the Credential. Public. */
  readonly keyId: string
  /** 32 byte HMAC key. Secret. */
  readonly secret: Uint8Array<ArrayBuffer>
}

/** Split an API key. Undefined when it is not a CodeLoops API key. */
export const parseApiKey = (apiKey: string): SigningKey | undefined => {
  const match = API_KEY.exec(apiKey)
  if (match === null) {
    return undefined
  }
  const encoded = match[2] as string
  const secret = fromBase64Url(encoded)
  // Only the canonical encoding of 32 bytes, so each secret has exactly one spelling.
  return secret.length === SECRET_BYTES && toBase64Url(secret) === encoded
    ? { keyId: `tok_${match[1]}`, secret }
    : undefined
}

/** Join a key id and secret into the API key handed to the user. */
export const formatApiKey = ({ keyId, secret }: SigningKey): string => {
  if (!CREDENTIAL.test(keyId) || secret.length !== SECRET_BYTES) {
    throw new Error("invalid key id or secret")
  }
  return `cl_${keyId.slice(4)}_${toBase64Url(secret)}`
}

/** A fresh random secret for a new API key. */
export const newSecret = (): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(SECRET_BYTES))

export interface CanonicalRequest {
  readonly method: string
  /** Absolute request URL. Only the path and query are signed. */
  readonly url: string
  readonly body: Uint8Array<ArrayBuffer>
  readonly timestamp: number
  readonly nonce: string
}

export const canonicalString = async (keyId: string, request: CanonicalRequest): Promise<string> => {
  const url = new URL(request.url)
  return [
    ALGORITHM,
    keyId,
    String(request.timestamp),
    request.nonce,
    request.method.toUpperCase(),
    url.pathname,
    url.search.replace(/^\?/, ""),
    await sha256Hex(request.body),
  ].join("\n")
}

export const signatureFor = async (key: SigningKey, request: CanonicalRequest): Promise<string> => {
  const hmac = await crypto.subtle.importKey("raw", key.secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return toHex(await crypto.subtle.sign("HMAC", hmac, encoder.encode(await canonicalString(key.keyId, request))))
}

/** 128 random bits, base64url. */
export const newNonce = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(16)))

export interface SignatureParts {
  readonly credential: string
  readonly timestamp: number
  readonly nonce: string
  readonly signature: string
}

export const formatAuthorization = (parts: SignatureParts): string =>
  `${SIGNATURE_SCHEME} Credential=${parts.credential}, Timestamp=${parts.timestamp}, Nonce=${parts.nonce}, Signature=${parts.signature}`

/** Parse a signed Authorization header. Undefined when anything is missing or malformed. */
export const parseAuthorization = (header: string): SignatureParts | undefined => {
  const prefix = `${SIGNATURE_SCHEME.toLowerCase()} `
  if (header.slice(0, prefix.length).toLowerCase() !== prefix) {
    return undefined
  }
  const fields = new Map<string, string>()
  for (const part of header.slice(prefix.length).split(",")) {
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
  return formatAuthorization({ credential: key.keyId, timestamp, nonce, signature })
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
