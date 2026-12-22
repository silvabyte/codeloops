// Builds the static landing page into packages/web/dist.
import { rm } from "node:fs/promises"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
export const outdir = join(root, "dist")

export async function buildSite(target = outdir): Promise<Bun.BuildOutput> {
  await rm(target, { recursive: true, force: true })
  const result = await Bun.build({
    entrypoints: [join(root, "index.html")],
    outdir: target,
    minify: true,
    sourcemap: "linked",
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    throw new Error("landing page build failed")
  }
  return result
}

if (import.meta.main) {
  const result = await buildSite()
  for (const output of result.outputs) console.error(`${output.path.replace(`${root}/`, "")}  ${output.size} B`)
}
