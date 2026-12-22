/**
 * Generates the TypeScript client in packages/client/src/generated from
 * openapi/openapi.json using @hey-api/openapi-ts. Run `bun run gen`.
 */

import { join } from "node:path"
import { createClient } from "@hey-api/openapi-ts"

const root = join(import.meta.dir, "..")

export const generateClient = (output: string) =>
  createClient({
    input: join(root, "openapi", "openapi.json"),
    output: { path: output, postProcess: [] },
    plugins: ["@hey-api/typescript", "@hey-api/sdk", "@hey-api/client-fetch"],
    logs: { level: "silent" },
  })

if (import.meta.main) {
  const output = join(root, "packages", "client", "src", "generated")
  await generateClient(output)
  process.stderr.write(`wrote ${output}\n`)
}
