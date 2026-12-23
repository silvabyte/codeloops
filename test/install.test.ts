/**
 * scripts/install.sh against fake releases on disk (file:// URLs), with an
 * isolated HOME. Proves the checksum and archive checks fail closed, the
 * symlink rule, and unsupported platforms.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, readlink, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { assetName, formula, sums, type Target } from "../scripts/release-assets.ts"
import { ROOT, tempDir } from "./helpers.ts"

const SCRIPT = join(ROOT, "scripts", "install.sh")
let dir: string

const native = (): Target => {
  const os = process.platform === "darwin" ? "darwin" : "linux"
  const arch = process.arch === "arm64" ? "arm64" : "x64"
  return `${os}-${arch}`
}

beforeAll(async () => {
  dir = await tempDir("codeloops-install-")
})

afterAll(() => rm(dir, { recursive: true, force: true }))

const sh = async (cmd: string[], cwd: string) => {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" })
  await proc.exited
  return proc.exitCode
}

/** A release dir holding one archive for this platform; files decides what the archive holds. */
const release = async (name: string, files: Record<string, string> = { codeloops: "#!/bin/sh\necho 9.9.9\n" }) => {
  const out = join(dir, name)
  const stage = join(dir, `${name}-stage`)
  await mkdir(out, { recursive: true })
  await mkdir(stage, { recursive: true })
  for (const [file, body] of Object.entries(files)) {
    await writeFile(join(stage, file), body)
    await chmod(join(stage, file), 0o755)
  }
  expect(await sh(["tar", "-czf", join(out, assetName(native())), ...Object.keys(files)], stage)).toBe(0)
  await sums(out)
  return out
}

const install = async (from: string, home: string, extra: Record<string, string> = {}) => {
  const proc = Bun.spawn(["sh", SCRIPT], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      CODELOOPS_DOWNLOAD_URL: `file://${from}`,
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  await proc.exited
  return { code: proc.exitCode, stdout, stderr }
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )

describe("install.sh", () => {
  test("installs, verifies the checksum, links the binary, and runs it", async () => {
    const home = await tempDir("codeloops-home-")
    try {
      const result = await install(await release("good"), home)
      expect(result.stderr).toContain("checksum ok")
      expect(result.code).toBe(0)
      expect(result.stderr).toContain("installed codeloops 9.9.9")
      const link = join(home, ".local", "bin", "codeloops")
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect(await readlink(link)).toBe(join(home, ".codeloops", "bin", "codeloops"))
      // Running it again upgrades in place.
      expect((await install(await release("good"), home)).code).toBe(0)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  test("a checksum mismatch stops before anything is installed", async () => {
    const home = await tempDir("codeloops-home-")
    try {
      const from = await release("tampered")
      await writeFile(join(from, "SHA256SUMS.txt"), `${"0".repeat(64)}  ${assetName(native())}\n`)
      const result = await install(from, home)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("checksum mismatch")
      expect(await exists(join(home, ".codeloops"))).toBe(false)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  test("a missing checksum entry or an archive with extra files is refused", async () => {
    const home = await tempDir("codeloops-home-")
    try {
      const noEntry = await release("no-entry")
      await writeFile(join(noEntry, "SHA256SUMS.txt"), "")
      expect((await install(noEntry, home)).stderr).toContain("no entry for")
      const extra = await release("extra", { codeloops: "#!/bin/sh\necho 1\n", "evil.sh": "rm -rf /\n" })
      const result = await install(extra, home)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("exactly one file named codeloops")
      expect(await exists(join(home, ".codeloops", "bin", "codeloops"))).toBe(false)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  test("never replaces a codeloops that is not a symlink", async () => {
    const home = await tempDir("codeloops-home-")
    try {
      const bin = join(home, "bin")
      await mkdir(bin, { recursive: true })
      await writeFile(join(bin, "codeloops"), "mine")
      const result = await install(await release("good2"), home, { CODELOOPS_BIN_DIR: bin })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("is not a symlink")
      expect(await Bun.file(join(bin, "codeloops")).text()).toBe("mine")
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  test("unsupported platforms stop and say so", async () => {
    const home = await tempDir("codeloops-home-")
    try {
      const fake = join(home, "fakebin")
      await mkdir(fake, { recursive: true })
      await writeFile(join(fake, "uname"), '#!/bin/sh\ncase "$1" in -s) echo FreeBSD ;; -m) echo riscv64 ;; esac\n')
      await chmod(join(fake, "uname"), 0o755)
      const result = await install(await release("good3"), home, { PATH: `${fake}:${process.env.PATH}` })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("no build for this platform (FreeBSD riscv64)")
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe("release assets", () => {
  test("the Homebrew formula pins every target's checksum", () => {
    const text = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]
      .map((t, i) => `${String(i).repeat(64)}  codeloops-${t}.tar.gz`)
      .join("\n")
    const rb = formula("0.6.0", text)
    expect(rb).toContain('version "0.6.0"')
    expect(rb).toContain("releases/download/v0.6.0/codeloops-darwin-arm64.tar.gz")
    expect(rb).toContain(`sha256 "${"3".repeat(64)}"`)
    expect(() => formula("0.6.0", "")).toThrow("no codeloops-darwin-arm64.tar.gz")
  })
})
