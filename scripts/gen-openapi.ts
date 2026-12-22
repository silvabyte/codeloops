/**
 * Writes openapi/openapi.json from the Effect HttpApi contract in
 * packages/api. The contract is the single source of truth; this file and the
 * generated client are derived from it. Run `bun run gen`.
 */

import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CodeLoopsApi } from "@codeloops/api"
import { OpenApi } from "effect/http-api"

export const SPEC_PATH = join(import.meta.dir, "..", "openapi", "openapi.json")

export const renderSpec = (): string => `${JSON.stringify(OpenApi.fromApi(CodeLoopsApi), null, 2)}\n`

if (import.meta.main) {
  await mkdir(dirname(SPEC_PATH), { recursive: true })
  await writeFile(SPEC_PATH, renderSpec())
  process.stderr.write(`wrote ${SPEC_PATH}\n`)
}
