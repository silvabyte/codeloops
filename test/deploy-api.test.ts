/**
 * deploy/deploy-api.sh, the forced SSH command on the API host, fed a bundle
 * on stdin the way deploy-api.yml sends it. The "codeloops" binary is a fake
 * that serves /health over HTTP, and a fake systemctl runs it as the live
 * server. Everything lives in a temp dir; no git, no real services. Proves
 * that a good bundle deploys, the same build inputs do not restart, a bad
 * bundle or failing smoke test never touches the live binary, an unhealthy
 * restart rolls back, and nothing but `deploy <sha256>` is accepted. Linux
 * only, like the API host.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { ROOT, tempDir } from "./helpers.ts"

const SCRIPT = join(ROOT, "deploy", "deploy-api.sh")
/** Each test runs the script one to three times, with real health waits. */
const TIMEOUT = 30_000
const INPUTS_A = "a".repeat(64)
const INPUTS_B = "b".repeat(64)

type Behavior = "ok" | "broken" | "live-crash"

/** The fake server binary. `broken` never starts; `live-crash` passes the smoke test but dies as the live unit. */
const fakeServer = (version: string, behavior: Behavior) => `#!${process.execPath}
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

let dir: string
let fake: string
let livePort: number

const env = () => ({
  ...process.env,
  HOME: join(dir, "home"),
  FAKE_DIR: fake,
  LIVE_PORT: String(livePort),
  CODELOOPS_DEPLOY_STATE: join(dir, "state"),
  CODELOOPS_DEPLOY_BIN: join(dir, "bin", "codeloops"),
  CODELOOPS_DEPLOY_SELF: join(dir, "bin", "codeloops-deploy-api"),
  CODELOOPS_DEPLOY_SYSTEMCTL: join(fake, "systemctl"),
  CODELOOPS_DEPLOY_HEALTH_URL: `http://127.0.0.1:${livePort}/health`,
  CODELOOPS_DEPLOY_SMOKE_PORT: String(freePort()),
  CODELOOPS_DEPLOY_WAIT: "3",
  CODELOOPS_DEPLOY_SETTLE: "0.3",
})

/** A bundle.tar.gz like deploy-api.yml builds: `codeloops` and `deploy-api.sh`. */
const bundle = async (version: string, behavior: Behavior = "ok") => {
  const src = join(dir, `bundle-${version}`)
  await mkdir(src, { recursive: true })
  await writeFile(join(src, "codeloops"), fakeServer(version, behavior))
  await writeFile(join(src, "deploy-api.sh"), `# deployer ${version}\n`)
  const tar = Bun.spawn(["tar", "-czf", "-", "-C", src, "codeloops", "deploy-api.sh"], { stdout: "pipe" })
  return new Uint8Array(await new Response(tar.stdout).arrayBuffer())
}

/** Runs the script as sshd would: the client's command in SSH_ORIGINAL_COMMAND, the bundle on stdin. */
const deploy = async (command: string, stdin: Uint8Array = new Uint8Array()) => {
  const proc = Bun.spawn(["bash", SCRIPT], {
    cwd: dir,
    env: { ...env(), SSH_ORIGINAL_COMMAND: command },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  await proc.exited
  return { code: proc.exitCode, out, err }
}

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
const deployed = () => read(join(dir, "state", "deployed"))
const DATA = '{"type":"tenant.created"}'

describe.skipIf(process.platform !== "linux")("deploy-api.sh", () => {
  beforeEach(async () => {
    dir = await tempDir("codeloops-deploy-")
    fake = join(dir, "fake")
    livePort = freePort()
    await mkdir(join(fake, "data"), { recursive: true })
    await mkdir(join(dir, "bin"), { recursive: true })
    await writeFile(join(fake, "systemctl"), FAKE_SYSTEMCTL)
    await chmod(join(fake, "systemctl"), 0o755)
    await writeFile(join(fake, "data", "principals.ndjson"), `${DATA}\n`)

    // Live state before any deploy: v1 installed and running from build inputs A.
    await writeFile(join(dir, "bin", "codeloops"), fakeServer("1.0.0", "ok"))
    await chmod(join(dir, "bin", "codeloops"), 0o755)
    await mkdir(join(dir, "state"), { recursive: true })
    await writeFile(join(dir, "state", "deployed"), `${INPUTS_A}\n`)
    Bun.spawnSync([join(fake, "systemctl"), "restart"], { env: env() })
    await rm(join(fake, "restarts"))
    for (let i = 0; i < 60 && !(await fetch(`http://127.0.0.1:${livePort}/health`).catch(() => null)); i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
  })

  afterEach(async () => {
    const pid = await read(join(fake, "live.pid"))
    if (pid !== "") process.kill(Number(pid))
    await rm(dir, { recursive: true, force: true })
  }, TIMEOUT)

  test(
    "deploys a new bundle and installs its deploy script",
    async () => {
      const result = await deploy(`deploy ${INPUTS_B}`, await bundle("2.0.0"))
      expect(result.err).toContain("deployed 2.0.0")
      expect(result.code).toBe(0)
      expect(await restarts()).toBe(1)
      expect(await liveVersion()).toBe("2.0.0")
      expect(await deployed()).toBe(INPUTS_B)
      expect(await read(join(dir, "bin", "codeloops-deploy-api"))).toBe("# deployer 2.0.0")
      expect(await read(join(fake, "data", "principals.ndjson"))).toBe(DATA)
    },
    TIMEOUT,
  )

  test(
    "does not restart when the build inputs are already live",
    async () => {
      const result = await deploy(`deploy ${INPUTS_A}`, await bundle("2.0.0"))
      expect(result.code).toBe(0)
      expect(result.err).toContain("already live")
      expect(await restarts()).toBe(0)
      expect(await liveVersion()).toBe("1.0.0")
    },
    TIMEOUT,
  )

  test(
    "accepts only `deploy <sha256>`",
    async () => {
      for (const command of ["", "bash", `deploy ${INPUTS_B} extra`, "deploy abc", `deploy ${INPUTS_B};id`]) {
        const result = await deploy(command, await bundle("2.0.0"))
        expect(result.code).toBe(64)
      }
      expect(await restarts()).toBe(0)
      expect(await liveVersion()).toBe("1.0.0")
    },
    TIMEOUT,
  )

  test(
    "a cut off bundle never reaches the live server",
    async () => {
      const full = await bundle("2.0.0")
      const result = await deploy(`deploy ${INPUTS_B}`, full.slice(0, full.length / 2))
      expect(result.code).toBe(1)
      expect(result.err).toContain("could not read the bundle")
      expect(await restarts()).toBe(0)
      expect(await liveVersion()).toBe("1.0.0")
    },
    TIMEOUT,
  )

  test(
    "a binary that fails the smoke test never reaches the live server",
    async () => {
      const result = await deploy(`deploy ${INPUTS_B}`, await bundle("2.0.0", "broken"))
      expect(result.code).toBe(1)
      expect(result.err).toContain("smoke test")
      expect(await restarts()).toBe(0)
      expect(await liveVersion()).toBe("1.0.0")
      expect(await deployed()).toBe(INPUTS_A)
    },
    TIMEOUT,
  )

  test(
    "rolls back when the new binary is unhealthy as the live server",
    async () => {
      const result = await deploy(`deploy ${INPUTS_B}`, await bundle("2.0.0", "live-crash"))
      expect(result.err).toContain("rolled back to 1.0.0")
      expect(result.code).toBe(1)
      expect(await restarts()).toBe(2)
      expect(await liveVersion()).toBe("1.0.0")
      expect(await deployed()).toBe(INPUTS_A)
      expect(await read(join(fake, "data", "principals.ndjson"))).toBe(DATA)

      // A fixed bundle deploys next time.
      const next = await deploy(`deploy ${INPUTS_B}`, await bundle("2.0.1"))
      expect(next.code).toBe(0)
      expect(await liveVersion()).toBe("2.0.1")
      expect(await deployed()).toBe(INPUTS_B)
    },
    TIMEOUT,
  )
})
