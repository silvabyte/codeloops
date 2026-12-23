/**
 * deploy/deploy-api.sh against a real git repo, a fake "codeloops" binary
 * that serves /health over HTTP, a fake systemctl that runs it as the live
 * server, and a fake GitHub API. Everything lives in a temp HOME. Proves that
 * a good commit deploys, irrelevant commits do not restart, a broken build or
 * failing smoke test never touches the live binary, an unhealthy restart rolls
 * back, and CI gates the deploy. Linux only, like the API host.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { ROOT, tempDir } from "./helpers.ts"

const SCRIPT = join(ROOT, "deploy", "deploy-api.sh")
/** Each test runs the script one to three times, with real health waits. */
const TIMEOUT = 30_000

type Behavior = "ok" | "broken" | "live-crash"

/** The fake server binary. `broken` never starts; `live-crash` passes the smoke test but dies as the live unit. */
const fakeServer = (version: string, behavior: Behavior) => `
const args = process.argv.slice(2)
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0) }
const behavior = ${JSON.stringify(behavior)}
if (behavior === "broken") process.exit(1)
if (behavior === "live-crash" && process.env.FAKE_LIVE === "1") process.exit(1)
const port = Number(args[args.indexOf("--port") + 1])
Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ ok: true, version: ${JSON.stringify(version)} }) })
`

/** Stands in for `systemctl --user`: restart runs $BIN as the live server on $LIVE_PORT. */
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
set -u
pidfile="$FAKE_DIR/live.pid"
alive() { [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }
case "$1" in
  restart)
    echo restart >>"$FAKE_DIR/restarts"
    if alive; then kill "$(cat "$pidfile")"; while alive; do sleep 0.05; done; fi
    FAKE_LIVE=1 nohup "$CODELOOPS_DEPLOY_BIN" serve --host 127.0.0.1 --port "$LIVE_PORT" --data "$FAKE_DIR/data" \\
      >>"$FAKE_DIR/live.log" 2>&1 9>&- &
    echo $! >"$pidfile"
    ;;
  is-active) alive ;;
  *) exit 1 ;;
esac
`

const freePort = () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = server.port ?? 0
  server.stop(true)
  return port
}

/**
 * The parent env without GIT_* variables. A git hook running these tests sets
 * GIT_DIR and GIT_INDEX_FILE, which would aim the test's git commands at the
 * real repo.
 */
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))

const run = async (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
  const proc = Bun.spawn(cmd, { cwd, env: { ...baseEnv, ...env }, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  await proc.exited
  return { code: proc.exitCode, out, err }
}

let dir: string
let fake: string
let origin: string
let livePort: number
let ciStatus: { status: string; conclusion: string | null } | undefined
let ciApi: ReturnType<typeof Bun.serve>

const env = () => ({
  HOME: join(dir, "home"),
  FAKE_DIR: fake,
  LIVE_PORT: String(livePort),
  CODELOOPS_DEPLOY_REPO: origin,
  CODELOOPS_DEPLOY_STATE: join(dir, "state"),
  CODELOOPS_DEPLOY_BIN: join(dir, "bin", "codeloops"),
  CODELOOPS_DEPLOY_SELF: join(dir, "bin", "codeloops-deploy-api"),
  CODELOOPS_DEPLOY_SYSTEMCTL: join(fake, "systemctl"),
  CODELOOPS_DEPLOY_HEALTH_URL: `http://127.0.0.1:${livePort}/health`,
  CODELOOPS_DEPLOY_SMOKE_PORT: String(freePort()),
  CODELOOPS_DEPLOY_GH_API: `http://127.0.0.1:${ciApi.port}`,
  CODELOOPS_DEPLOY_WAIT: "3",
  CODELOOPS_DEPLOY_SETTLE: "0.3",
  CODELOOPS_DEPLOY_BUILD: `mkdir -p dist && { echo '#!${process.execPath}'; cat packages/server/fake.ts; } > dist/codeloops && chmod +x dist/codeloops`,
})

const deploy = () => run(["bash", SCRIPT], dir, env())
const git = (...args: string[]) => run(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], origin)

const commit = async (files: Record<string, string>) => {
  for (const [file, body] of Object.entries(files)) {
    await mkdir(join(origin, file, ".."), { recursive: true })
    await writeFile(join(origin, file), body)
  }
  await git("add", "-A")
  await git("commit", "-q", "-m", "change")
  return (await git("rev-parse", "HEAD")).out.trim()
}

const release = (version: string, behavior: Behavior = "ok") =>
  commit({ "packages/server/fake.ts": fakeServer(version, behavior) })

const liveVersion = async () => {
  const body = (await (await fetch(`http://127.0.0.1:${livePort}/health`)).json()) as { version: string }
  return body.version
}

const read = (path: string) =>
  readFile(path, "utf8").then(
    (text) => text.trim(),
    () => "",
  )
const restarts = async () => (await read(join(fake, "restarts"))).split("\n").filter(Boolean).length
const state = (name: string) => read(join(dir, "state", name))

describe.skipIf(process.platform !== "linux")("deploy-api.sh", () => {
  beforeEach(async () => {
    dir = await tempDir("codeloops-deploy-")
    fake = join(dir, "fake")
    origin = join(dir, "origin")
    livePort = freePort()
    ciStatus = undefined
    ciApi = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({ workflow_runs: ciStatus === undefined ? [] : [{ name: "CI", run_attempt: 1, ...ciStatus }] }),
    })
    await mkdir(join(fake, "data"), { recursive: true })
    await mkdir(join(dir, "bin"), { recursive: true })
    await mkdir(origin, { recursive: true })
    await writeFile(join(fake, "systemctl"), FAKE_SYSTEMCTL)
    await chmod(join(fake, "systemctl"), 0o755)
    await writeFile(join(fake, "data", "principals.ndjson"), '{"type":"tenant.created"}\n')
    await git("init", "-q", "-b", "main")

    // Live state before any automatic deploy: v1 installed and running, its commit recorded.
    const v1 = await release("1.0.0")
    await writeFile(join(dir, "bin", "codeloops"), `#!${process.execPath}\n${fakeServer("1.0.0", "ok")}`)
    await chmod(join(dir, "bin", "codeloops"), 0o755)
    await mkdir(join(dir, "state"), { recursive: true })
    await writeFile(join(dir, "state", "deployed"), `${v1}\n`)
    await run([join(fake, "systemctl"), "restart"], dir, env())
    await rm(join(fake, "restarts"))
  })

  afterEach(async () => {
    const pid = await read(join(fake, "live.pid"))
    if (pid !== "") process.kill(Number(pid))
    ciApi.stop(true)
    await rm(dir, { recursive: true, force: true })
  }, TIMEOUT)

  test(
    "does nothing when main is already deployed",
    async () => {
      await new Promise((r) => setTimeout(r, 300))
      const result = await deploy()
      expect(result.code).toBe(0)
      expect(await restarts()).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "deploys a new server commit once CI passes, and installs the new deploy script",
    async () => {
      const v2 = await commit({
        "packages/server/fake.ts": fakeServer("2.0.0", "ok"),
        "deploy/deploy-api.sh": "# new deployer\n",
      })

      ciStatus = { status: "in_progress", conclusion: null }
      const pending = await deploy()
      expect(pending.code).toBe(0)
      expect(pending.err).toContain("pending")
      expect(await restarts()).toBe(0)

      ciStatus = { status: "completed", conclusion: "success" }
      const result = await deploy()
      expect(result.err).toContain(`deployed ${v2}`)
      expect(result.code).toBe(0)
      expect(await liveVersion()).toBe("2.0.0")
      expect(await state("deployed")).toBe(v2)
      expect(await read(join(dir, "bin", "codeloops-deploy-api"))).toBe("# new deployer")
      expect(await read(join(fake, "data", "principals.ndjson"))).toBe('{"type":"tenant.created"}')
    },
    TIMEOUT,
  )

  test(
    "does not deploy when CI failed",
    async () => {
      await release("2.0.0")
      ciStatus = { status: "completed", conclusion: "failure" }
      const result = await deploy()
      expect(result.code).toBe(0)
      expect(result.err).toContain("concluded failure")
      expect(await restarts()).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "records commits without server changes and does not restart",
    async () => {
      const docs = await commit({ "docs/NOTES.md": "notes\n" })
      const result = await deploy()
      expect(result.code).toBe(0)
      expect(await state("deployed")).toBe(docs)
      expect(await restarts()).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "a binary that fails the smoke test never reaches the live server",
    async () => {
      const bad = await release("2.0.0", "broken")
      ciStatus = { status: "completed", conclusion: "success" }
      const result = await deploy()
      expect(result.code).toBe(1)
      expect(result.err).toContain("smoke test")
      expect(await restarts()).toBe(0)
      expect(await liveVersion()).toBe("1.0.0")
      expect(await state("failed")).toBe(bad)

      // Main stays on the bad commit: report it, do not retry.
      const again = await deploy()
      expect(again.code).toBe(1)
      expect(again.err).toContain("waiting for a new commit")
    },
    TIMEOUT,
  )

  test(
    "rolls back when the new binary is unhealthy as the live server",
    async () => {
      const bad = await release("2.0.0", "live-crash")
      ciStatus = { status: "completed", conclusion: "success" }
      const result = await deploy()
      expect(result.err).toContain("rolled back to 1.0.0")
      expect(result.code).toBe(1)
      expect(await restarts()).toBe(2)
      expect(await liveVersion()).toBe("1.0.0")
      expect(await state("failed")).toBe(bad)
      expect(await read(join(fake, "data", "principals.ndjson"))).toBe('{"type":"tenant.created"}')

      // A docs commit on top of the bad one builds the same binary: no retry, no restart.
      const docs = await commit({ "docs/NOTES.md": "notes\n" })
      const skipped = await deploy()
      expect(skipped.code).toBe(1)
      expect(skipped.err).toContain("waiting for a fix")
      expect(await restarts()).toBe(2)
      expect(await state("failed")).toBe(docs)

      // The next good commit deploys and clears the failure.
      const fixed = await release("2.0.1")
      const next = await deploy()
      expect(next.code).toBe(0)
      expect(await liveVersion()).toBe("2.0.1")
      expect(await state("deployed")).toBe(fixed)
      expect(await state("failed")).toBe("")
    },
    TIMEOUT,
  )
})
