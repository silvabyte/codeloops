/**
 * Request signing. Every authenticated request is signed with the API key,
 * which never goes on the wire after it is issued.
 *
 * An API key is `cl_<id>_<private key>`: <id> is the 24 character suffix of
 * the key id (`tok_<id>`), and <private key> is a 32 byte Ed25519 private key
 * (the RFC 8032 seed), base64url. The key id is public. The server stores
 * only the matching public key, so it holds no secret that can sign.
 *
 * Every signed request carries one header:
 *
 *   Authorization: CodeLoops-Ed25519 Credential=<key id>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>
 *
 * Signature is hex(Ed25519-sign(private key, canonical)), 64 bytes, where
 * canonical is these lines joined with "\n":
 *
 *   CODELOOPS-ED25519
 *   <key id>
 *   <timestamp>
 *   <nonce>
 *   <METHOD>
 *   <path>           URL pathname as sent
 *   <query>          URL search without the leading "?", or empty
 *   <hex(SHA-256(body))>
 *
 * The server checks that the timestamp is within SIGNATURE_WINDOW_SECONDS of
 * its clock, that the signature verifies with the key's public key, and that
 * the key has not used the nonce before. Pure Web Crypto, so it runs in Bun
 * and browsers.
 */

export const SIGNATURE_SCHEME = "CodeLoops-Ed25519"
export const SIGNATURE_WINDOW_SECONDS = 300

const ALGORITHM = "CODELOOPS-ED25519"
const API_KEY = /^cl_([0-9a-z]{24})_([A-Za-z0-9_-]{43})$/
const CREDENTIAL = /^tok_[0-9a-z]{24}$/
const NONCE = /^[A-Za-z0-9_-]{16,128}$/
const SIGNATURE = /^[0-9a-f]{128}$/
const TIMESTAMP = /^[0-9]{1,12}$/
const KEY_BYTES = 32
/** DER prefix that wraps a raw Ed25519 private key as PKCS#8, the form Web Crypto imports. */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
])

const encoder = new TextEncoder()

const toHex = (bytes: ArrayBuffer): string => {
  let out = ""
  for (const byte of new Uint8Array(bytes)) {
    out += byte.toString(16).padStart(2, "0")
  }
  return out
}

const fromHex = (hex: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))

export const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")

export const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0))

const sha256Hex = async (data: Uint8Array<ArrayBuffer>): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", data))

/** An API key split into its public id and its private key. */
export interface SigningKey {
  /** Key id (`tok_...`), sent as the Credential. Public. */
  readonly keyId: string
  /** 32 byte Ed25519 private key. Secret; only the client has it. */
  readonly privateKey: Uint8Array<ArrayBuffer>
}

/** Split an API key. Undefined when it is not a CodeLoops API key. */
export const parseApiKey = (apiKey: string): SigningKey | undefined => {
  const match = API_KEY.exec(apiKey)
  if (match === null) {
    return undefined
  }
  const encoded = match[2] as string
  const privateKey = fromBase64Url(encoded)
  // Only the canonical encoding of 32 bytes, so each key has exactly one spelling.
  return privateKey.length === KEY_BYTES && toBase64Url(privateKey) === encoded
    ? { keyId: `tok_${match[1]}`, privateKey }
    : undefined
}

/** Join a key id and private key into the API key handed to the user. */
export const formatApiKey = ({ keyId, privateKey }: SigningKey): string => {
  if (!CREDENTIAL.test(keyId) || privateKey.length !== KEY_BYTES) {
    throw new Error("invalid key id or private key")
  }
  return `cl_${keyId.slice(4)}_${toBase64Url(privateKey)}`
}

/** A fresh key pair: the private key goes to the user once, the public key is all the server keeps. */
export const newKeyPair = async (): Promise<{
  readonly privateKey: Uint8Array<ArrayBuffer>
  readonly publicKey: Uint8Array<ArrayBuffer>
}> => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
  return {
    privateKey: pkcs8.slice(PKCS8_PREFIX.length),
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  }
}

const importPrivateKey = (privateKey: Uint8Array<ArrayBuffer>): Promise<CryptoKey> => {
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + privateKey.length)
  pkcs8.set(PKCS8_PREFIX)
  pkcs8.set(privateKey, PKCS8_PREFIX.length)
  return crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", false, ["sign"])
}

/** Import a raw 32 byte public key for verifySignature. Rejects anything else. */
export const importPublicKey = (publicKey: Uint8Array<ArrayBuffer>): Promise<CryptoKey> => {
  if (publicKey.length !== KEY_BYTES) {
    return Promise.reject(new Error(`public key must be ${KEY_BYTES} bytes`))
  }
  return crypto.subtle.importKey("raw", publicKey, "Ed25519", false, ["verify"])
}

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

export const signatureFor = async (key: SigningKey, request: CanonicalRequest): Promise<string> =>
  toHex(
    await crypto.subtle.sign(
      "Ed25519",
      await importPrivateKey(key.privateKey),
      encoder.encode(await canonicalString(key.keyId, request)),
    ),
  )

/** True when signature (hex) is keyId's signature of request under publicKey. */
export const verifySignature = async (
  publicKey: CryptoKey,
  keyId: string,
  request: CanonicalRequest,
  signature: string,
): Promise<boolean> => {
  if (!SIGNATURE.test(signature)) {
    return false
  }
  return crypto.subtle.verify(
    "Ed25519",
    publicKey,
    fromHex(signature),
    encoder.encode(await canonicalString(keyId, request)),
  )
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
