import { randomBytes } from "node:crypto"

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"

const randomBase36 = (length: number): string => {
  const bytes = randomBytes(length)
  let out = ""
  for (const byte of bytes) {
    out += ALPHABET[byte % ALPHABET.length]
  }
  return out
}

/** Time ordered, lowercase, URL and filename safe: 10 time chars then 14 random. */
const sortable = (prefix: string): string => `${prefix}_${Date.now().toString(36).padStart(10, "0")}${randomBase36(14)}`

export const newSessionId = (): string => sortable("ses")
export const newEntryId = (): string => sortable("ent")
export const newTokenId = (): string => sortable("tok")
export const newInviteId = (): string => sortable("inv")

/** Bearer token secret. Only its SHA-256 hash is persisted. */
export const newTokenSecret = (): string => `cl_${randomBytes(24).toString("base64url")}`

/** Single-use invite code. Only its SHA-256 hash is persisted. */
export const newInviteSecret = (): string => `clinv_${randomBytes(18).toString("base64url")}`

export const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const SESSION_ID = /^ses_[0-9a-z]{16,40}$/

export const now = (): string => new Date().toISOString()
