import { mkdir, open, readFile } from "node:fs/promises"
import { dirname } from "node:path"

const NEWLINE = 0x0a

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"

/** Raw text of an NDJSON file, or the empty string when it does not exist yet. */
export const readText = async (path: string): Promise<string> => {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (isMissing(error)) {
      return ""
    }
    throw error
  }
}

/**
 * Parse NDJSON text. A line that is not valid JSON can only come from a write
 * torn by a crash; it is skipped and reported instead of failing the read.
 */
export const parseLines = (text: string, source: string): unknown[] => {
  const values: unknown[] = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue
    }
    try {
      values.push(JSON.parse(line))
    } catch {
      process.stderr.write(`codeloops: skipped unreadable line in ${source}\n`)
    }
  }
  return values
}

export const readLines = async (path: string): Promise<unknown[]> => parseLines(await readText(path), path)

/**
 * Append values as NDJSON lines. Files are only ever opened for append. If a
 * previous write was torn mid-line, a newline is written first so the torn
 * fragment stays isolated on its own line.
 */
export const appendLines = async (path: string, values: ReadonlyArray<unknown>): Promise<void> => {
  if (values.length === 0) {
    return
  }
  await mkdir(dirname(path), { recursive: true })
  const handle = await open(path, "a+")
  try {
    const { size } = await handle.stat()
    let prefix = ""
    if (size > 0) {
      const last = Buffer.alloc(1)
      await handle.read(last, 0, 1, size - 1)
      if (last[0] !== NEWLINE) {
        prefix = "\n"
      }
    }
    const body = values.map((value) => JSON.stringify(value)).join("\n")
    await handle.appendFile(`${prefix}${body}\n`, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Create the file if it does not exist, without touching existing content. */
export const touch = async (path: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  const handle = await open(path, "a")
  await handle.close()
}
