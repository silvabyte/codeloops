import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const VERSION = "v1"

/**
 * Seals API key secrets at rest with AES-256-GCM. Request signing needs the
 * raw secret on the server, so principals.ndjson stores it sealed with a
 * server key that lives outside the data directory. A copy of the data
 * directory alone cannot sign requests. Each sealed value is bound to its key
 * id, so sealed secrets cannot be swapped between keys.
 */
export class Vault {
  private readonly key: Buffer

  constructor(key: Uint8Array) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`server key must be ${KEY_BYTES} bytes`)
    }
    this.key = Buffer.from(key)
  }

  /** A vault with a random key, for tests and throwaway servers. */
  static ephemeral(): Vault {
    return new Vault(randomBytes(KEY_BYTES))
  }

  /**
   * Load the server key from path, creating it (mode 0600) when missing.
   * Refuses a key file that group or others can read.
   */
  static async load(path: string): Promise<Vault> {
    const existing = await stat(path).catch(() => undefined)
    if (existing === undefined) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      try {
        await writeFile(path, `${randomBytes(KEY_BYTES).toString("base64url")}\n`, { flag: "wx", mode: 0o600 })
      } catch (error) {
        // Another process created it first; use theirs.
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error
        }
      }
      await chmod(path, 0o600)
    } else if ((existing.mode & 0o077) !== 0) {
      throw new Error(`server key ${path} is readable by group or others; run: chmod 600 ${path}`)
    }
    const key = Buffer.from((await readFile(path, "utf8")).trim(), "base64url")
    if (key.length !== KEY_BYTES) {
      throw new Error(`server key ${path} is not ${KEY_BYTES} bytes of base64url`)
    }
    return new Vault(key)
  }

  seal(id: string, secret: Uint8Array): string {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    cipher.setAAD(Buffer.from(id))
    const sealed = Buffer.concat([cipher.update(secret), cipher.final(), cipher.getAuthTag()])
    return `${VERSION}.${iv.toString("base64url")}.${sealed.toString("base64url")}`
  }

  /** The secret, or undefined when it was sealed with another server key or for another id. */
  open(id: string, sealed: string): Uint8Array<ArrayBuffer> | undefined {
    const [version, iv, body] = sealed.split(".")
    if (version !== VERSION || iv === undefined || body === undefined) {
      return undefined
    }
    const bytes = Buffer.from(body, "base64url")
    if (bytes.length <= TAG_BYTES) {
      return undefined
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"))
      decipher.setAAD(Buffer.from(id))
      decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES))
      const plain = Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)), decipher.final()])
      return new Uint8Array(plain)
    } catch {
      return undefined
    }
  }
}
