/**
 * Writes skills/codeloops/SKILL.md from packages/cli/src/guide.ts, so the
 * checked-in skill matches `codeloops prompt --skill`. Run `bun run gen`.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { skill } from "../packages/cli/src/guide.ts"

export const SKILL_PATH = join(import.meta.dir, "..", "skills", "codeloops", "SKILL.md")

if (import.meta.main) {
  await mkdir(dirname(SKILL_PATH), { recursive: true })
  await writeFile(SKILL_PATH, skill())
  process.stderr.write(`wrote ${SKILL_PATH}\n`)
}
