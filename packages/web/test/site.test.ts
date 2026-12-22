import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildSite } from "../src/build.ts"
import { isAgentId, MARKS } from "../src/icons.ts"
import { type Frame, loopSegments, pingPong, pointOnLoop, sample, typed, visibility, within } from "../src/motion.ts"
import { AGENTS, packetFrames, ringPoint, SCENES, sceneAt, T } from "../src/story.ts"

const html = await Bun.file(join(import.meta.dir, "..", "index.html")).text()

describe("motion", () => {
  test("sample holds the ends and eases between frames", () => {
    const frames: Frame<{ x: number }>[] = [
      [0.2, { x: 0 }],
      [0.6, { x: 10 }],
    ]
    expect(sample(frames, 0).x).toBe(0)
    expect(sample(frames, 0.4).x).toBeCloseTo(5)
    expect(sample(frames, 1).x).toBe(10)
  })

  test("visibility fades in, holds, and fades out", () => {
    expect(visibility(0.1, 0.2, 0.4)).toBe(0)
    expect(visibility(0.3, 0.2, 0.4)).toBe(1)
    expect(visibility(0.5, 0.2, 0.4)).toBe(0)
    expect(within(0.5, 0.5, 0.5)).toBe(1)
  })

  test("the loop passes through every agent in order", () => {
    const points = AGENTS.map((_, i) => ringPoint(i))
    const segments = loopSegments(points)
    points.forEach((point, i) => {
      const at = pointOnLoop(segments, i)
      expect(at.x).toBeCloseTo(point.x)
      expect(at.y).toBeCloseTo(point.y)
    })
  })

  test("pingPong and typed stay in range", () => {
    expect(pingPong(1.5)).toBeCloseTo(0.5)
    expect(pingPong(2)).toBe(0)
    expect(typed("pickup", 0.5)).toBe("pic")
    expect(typed("pickup", 2)).toBe("pickup")
  })
})

describe("story", () => {
  test("scenes run problem, codeloops, handoff", () => {
    expect(SCENES.map((s) => s.id)).toEqual(["problem", "codeloops", "handoff"])
    expect(sceneAt(0)).toBe("problem")
    expect(sceneAt(0.45)).toBe("codeloops")
    expect(sceneAt(0.8)).toBe("handoff")
  })

  test("every timeline window starts before it ends, inside 0..1", () => {
    const moments: Record<string, number> = T
    for (const [key, start] of Object.entries(moments)) {
      expect(start).toBeGreaterThanOrEqual(0)
      expect(start).toBeLessThanOrEqual(1)
      if (key.endsWith("Start")) expect(moments[key.replace(/Start$/, "End")]).toBeGreaterThan(start)
    }
  })

  test("the session travels codex to claude to chatgpt", () => {
    const at = (p: number) => Math.round(sample(packetFrames, p).u) % AGENTS.length
    expect(AGENTS[at(T.terminalStart)]?.id).toBe("codex")
    expect(AGENTS[at(T.terminalEnd)]?.id).toBe("claude")
    expect(AGENTS[at(T.chatEnd)]?.id).toBe("chatgpt")
  })

  test("copy beats are ordered and do not overlap", () => {
    const beats = [...html.matchAll(/data-in="([\d.]+)" data-out="([\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])])
    expect(beats.length).toBeGreaterThanOrEqual(6)
    for (let i = 1; i < beats.length; i++) expect(beats[i]?.[0]).toBeGreaterThanOrEqual(beats[i - 1]?.[1] ?? 1)
  })

  test("copy follows the docs rules and keeps the license visible", () => {
    expect(html).not.toContain("\u2014")
    expect(html).toContain("MIT license")
    expect(html).toContain('id="start"')
  })
})

describe("icons", () => {
  test("every agent and every icon slot in the markup has a brand mark", () => {
    for (const agent of AGENTS) expect(MARKS[agent.id].path.length).toBeGreaterThan(0)
    const slots = [...html.matchAll(/data-icon="([^"]+)"/g)].map((m) => m[1] ?? "")
    expect(slots.length).toBeGreaterThan(0)
    for (const id of slots) expect(isAgentId(id)).toBe(true)
  })
})

describe("build", () => {
  test("bundles a static site with hashed assets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codeloops-web-"))
    try {
      await buildSite(dir)
      const files = await readdir(dir)
      expect(files).toContain("index.html")
      const built = await Bun.file(join(dir, "index.html")).text()
      for (const asset of [".js", ".css", ".svg"]) {
        const name = files.find((f) => f.endsWith(asset))
        expect(name).toBeDefined()
        expect(built).toContain(`./${name}`)
      }
      expect(built).not.toContain("src/main.ts")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
