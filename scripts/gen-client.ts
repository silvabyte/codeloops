/**
 * Generates the TypeScript client in packages/client/src/generated from
 * openapi/openapi.json using @hey-api/openapi-ts. Run `bun run gen`.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@hey-api/openapi-ts"

const root = join(import.meta.dir, "..")

/** The signature scheme is not one the generator supports; the client facade signs every request itself. */
const FACADE_SCHEMES = ["signed"]

interface Spec {
  readonly paths: Record<string, Record<string, { security?: Record<string, unknown>[] }>>
  readonly components: { readonly securitySchemes: Record<string, unknown> }
}

/** The committed spec without facade-only security schemes. */
const clientSpec = async (): Promise<Spec> => {
  const spec = JSON.parse(await readFile(join(root, "openapi", "openapi.json"), "utf8")) as Spec
  for (const name of FACADE_SCHEMES) {
    delete spec.components.securitySchemes[name]
  }
  for (const methods of Object.values(spec.paths)) {
    for (const op of Object.values(methods)) {
      if (op.security !== undefined) {
        op.security = op.security.filter((requirement) => !FACADE_SCHEMES.some((name) => name in requirement))
      }
    }
  }
  return spec
}

export const generateClient = async (output: string) => {
  const dir = await mkdtemp(join(tmpdir(), "codeloops-spec-"))
  try {
    const input = join(dir, "openapi.json")
    await writeFile(input, JSON.stringify(await clientSpec()))
    await createClient({
      input,
      output: { path: output, postProcess: [] },
      plugins: ["@hey-api/typescript", "@hey-api/sdk", "@hey-api/client-fetch"],
      logs: { level: "silent" },
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const output = join(root, "packages", "client", "src", "generated")
  await generateClient(output)
  process.stderr.write(`wrote ${output}\n`)
}
