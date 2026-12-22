#!/usr/bin/env bun
import { run } from "./commands.ts"

const code = await run(Bun.argv.slice(2), {
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  stdin: () => Bun.stdin.text(),
})
process.exit(code)
