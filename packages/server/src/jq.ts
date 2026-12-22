import { InvalidQuery } from "@codeloops/api"
import type * as Schema from "effect/Schema"

export type Json = typeof Schema.Json.Type

export interface JqOptions {
  /** jq executable. Defaults to CODELOOPS_JQ or jq on PATH. */
  readonly binary?: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

/**
 * jq can load modules and JSON data files with import and include. A filter
 * could use that to read files outside the caller's scope, so both are
 * rejected. Input arrives on stdin only and jq runs with an empty
 * environment, so $ENV and input_filename reveal nothing.
 */
const FORBIDDEN = /\b(import|include|modulemeta|get_search_list|input_filename)\b|\$__prog/

export const resolveJq = (binary?: string): string | undefined =>
  binary ?? process.env.CODELOOPS_JQ ?? Bun.which("jq") ?? undefined

export class Jq {
  private readonly binary: string
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number

  constructor(options: JqOptions = {}) {
    const binary = resolveJq(options.binary)
    if (binary === undefined) {
      throw new Error("jq was not found. Install jq 1.7+ or set CODELOOPS_JQ to its path.")
    }
    this.binary = binary
    this.timeoutMs = options.timeoutMs ?? 5_000
    this.maxOutputBytes = options.maxOutputBytes ?? 16 * 1024 * 1024
  }

  /** Run filter over records (streamed as NDJSON, or one array when slurp is set). */
  async run(filter: string, records: ReadonlyArray<unknown>, slurp = false): Promise<Json[]> {
    if (FORBIDDEN.test(filter)) {
      throw new InvalidQuery({ message: "import, include, and module introspection are not allowed in queries" })
    }
    const input = records.map((record) => JSON.stringify(record)).join("\n")
    // A leading space keeps a filter like "-1" from being parsed as a flag.
    const args = [this.binary, "-c", ...(slurp ? ["-s"] : []), ` ${filter}`]
    const proc = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill()
    }, this.timeoutMs)
    try {
      // Drain output while writing input so large inputs cannot deadlock on full pipes.
      const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      try {
        proc.stdin.write(input.length > 0 ? `${input}\n` : "")
        await proc.stdin.end()
      } catch {
        // jq exited before reading all input, for example on a compile error.
        // Its exit code and stderr below report why.
      }
      const [stdout, stderr, code] = await output
      if (timedOut) {
        throw new InvalidQuery({ message: `jq timed out after ${this.timeoutMs} ms` })
      }
      if (code !== 0) {
        throw new InvalidQuery({ message: `jq: ${stderr.trim().slice(0, 1_000) || `exited with ${code}`}` })
      }
      if (stdout.length > this.maxOutputBytes) {
        throw new InvalidQuery({ message: "query output is too large; narrow the filter" })
      }
      return stdout
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Json)
    } finally {
      clearTimeout(timer)
    }
  }
}
