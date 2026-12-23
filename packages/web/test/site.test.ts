import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { VERSION } from "@codeloops/api"
import { parseApiKey, signatureFor } from "@codeloops/api/signing"
import { skill } from "../../cli/src/guide.ts"
import { agentFiles, buildSite, headers, parseChangelog } from "../src/build.ts"
import { FLOW, flowStage } from "../src/flow.ts"
import { type AgentId, agentMarkClass, isAgentId, MARKS } from "../src/icons.ts"
import { type Frame, loopSegments, pingPong, pointOnLoop, sample, typed, visibility, within } from "../src/motion.ts"
import { nameSlug, PLACEHOLDER_NAME } from "../src/onboard.ts"
import { AGENTS, packetFrames, ringPoint, SCENES, sceneAt, T } from "../src/story.ts"

const html = await Bun.file(join(import.meta.dir, "..", "index.html")).text()
const css = await Bun.file(join(import.meta.dir, "..", "src", "styles.css")).text()

/** Every CSS rule as [selector, declarations], comments stripped, media queries included. */
const cssRules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  (m) => [(m[1] ?? "").trim(), (m[2] ?? "").trim()] as const,
)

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

describe("onboarding", () => {
  test("the page leads with an agent prompt, then agent and terminal setup, verify, works with, and limits", () => {
    const order = [
      "data-copy-text>Read https://codeloops.ai/llms.txt",
      'id="start"',
      'data-tab="agent"',
      'id="verify"',
      'id="works"',
      'id="fits"',
      'id="limits"',
      'id="faq"',
    ]
    const at = order.map((marker) => html.indexOf(marker))
    for (const index of at) expect(index).toBeGreaterThan(-1)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(html.indexOf('data-tab="agent"')).toBeLessThan(html.indexOf('data-tab="terminal"'))
    expect(html).toContain("curl -fsSL https://codeloops.ai/install.sh | sh")
    expect(html).not.toContain("git clone")
    expect(html).not.toContain("tenant acme")
  })

  test("the limits block states the current version", () => {
    const [major, minor] = VERSION.split(".")
    expect(html).toContain(`Version ${major}.${minor}, pre-1.0.`)
  })

  test("the name field makes a valid tenant slug, and the placeholder is a reserved name", () => {
    expect(nameSlug("Mat Silva")).toBe("mat-silva")
    expect(nameSlug("  José's Shop! ")).toBe("jose-s-shop")
    expect(nameSlug("")).toBe(PLACEHOLDER_NAME)
    expect(nameSlug("---")).toBe(PLACEHOLDER_NAME)
    expect(nameSlug("x".repeat(80))).toHaveLength(40)
  })
})

describe("hand off and pick up", () => {
  test("the demo types the hand off, sends the session, then types the pick up", () => {
    expect(FLOW.handoffEnd).toBeLessThanOrEqual(FLOW.sendStart)
    expect(FLOW.sendEnd).toBeLessThanOrEqual(FLOW.pickupStart)
    expect(flowStage(0)).toBe("handoff")
    expect(flowStage(0.5)).toBe("send")
    expect(flowStage(0.8)).toBe("pickup")
    expect(flowStage(1)).toBe("done")
  })

  test("each window shows what you say and the command the agent runs", () => {
    const flow = html.slice(html.indexOf("data-flow>"), html.indexOf('class="selfhost"'))
    expect(flow).toContain('t--you">&gt; hand off the remove-cookies work to Claude using CodeLoops<')
    expect(flow).toContain("codeloops handoff ses_7Kq2 --agent codex --to claude --note")
    expect(flow).toContain('say "pick up the remove-cookies work from CodeLoops."')
    expect(flow).toContain('t--you">&gt; pick up the remove-cookies work from CodeLoops<')
    expect(flow).toContain("codeloops pickup remove cookies --from codex --agent claude")
  })

  test("both windows name the work the same way", () => {
    const flow = html.slice(html.indexOf("data-flow>"), html.indexOf('class="selfhost"'))
    const said = [...flow.matchAll(/(?:hand off|pick up) (the [\w-]+ work)/g)].map((match) => match[1])
    expect(said).toEqual(["the remove-cookies work", "the remove-cookies work", "the remove-cookies work"])
    expect(flow.replaceAll("~/src/xyz", "")).not.toMatch(/xyz/i)
  })

  test("self-hosting is copyable code, with the binary first and then docker", () => {
    const selfhost = html.slice(html.indexOf('class="selfhost"'), html.indexOf('id="verify"'))
    expect(selfhost.indexOf('data-tab="binary"')).toBeLessThan(selfhost.indexOf('data-tab="docker"'))
    expect(selfhost).toContain("codeloops serve</code></pre>")
    expect(selfhost).toContain("docker build -t codeloops https://github.com/silvabyte/codeloops.git")
    expect(selfhost.match(/data-copy>/g)?.length).toBe(2)
  })
})

describe("icons", () => {
  test("every agent and every icon slot in the markup has a brand mark", () => {
    for (const agent of AGENTS) expect(MARKS[agent.id].path.length).toBeGreaterThan(0)
    const slots = [...html.matchAll(/data-icon="([^"]+)"/g)].map((m) => m[1] ?? "")
    expect(slots.length).toBeGreaterThan(0)
    for (const id of slots) expect(isAgentId(id)).toBe(true)
  })

  test("agent marks do not share the header logo's brand class", () => {
    expect(html).toContain('<a class="brand"')
    expect(html).toContain('<svg class="brand__mark"')
    for (const id of Object.keys(MARKS) as AgentId[]) {
      const classes = agentMarkClass(id).split(" ")
      expect(classes.some((c) => c === "brand" || c.startsWith("brand_") || c.startsWith("brand-"))).toBe(false)
    }
  })

  test("only the header logo rules style .brand, and the mark keeps its size", () => {
    // A second bare .brand rule (for agent marks) once crushed the header logo to 0px wide.
    const brandRules = cssRules.filter(([selector]) => /\.brand(?![\w-])/.test(selector))
    expect(brandRules.map(([selector]) => selector)).toEqual([".brand"])
    const mark = cssRules.filter(([selector]) => /\.brand__mark(?![\w-])/.test(selector))
    expect(mark.map(([selector]) => selector)).toEqual([".brand__mark"])
    expect(mark[0]?.[1]).toContain("width: 34px")
    expect(mark[0]?.[1]).toContain("height: 28px")
  })
})

describe("agent files", () => {
  const files = agentFiles()

  test("llms.txt is a short policy: consent, stop conditions, and a definition of done", async () => {
    const llms = (await files)["llms.txt"] ?? ""
    expect(llms).toStartWith("# CodeLoops\n\n> ")
    expect(llms).toContain("Ask the human before running an installer.")
    expect(llms).toContain("If there is no\nbuild for this platform, stop and say so.")
    expect(llms).toContain("Never invent\nthem")
    expect(llms).toContain("## Done means")
    expect(llms).not.toContain("{{VERSION}}")
  })

  test("every file follows the docs rules and every codeloops.ai link points at a file we ship", async () => {
    const all = await files
    const shipped = new Set([...Object.keys(all), "install.sh", ""])
    for (const [path, body] of Object.entries(all)) {
      expect(body, path).not.toContain("\u2014")
      for (const [, link] of body.matchAll(/https:\/\/codeloops\.ai\/([\w.-]*[\w-])?/g)) {
        expect(shipped.has(link ?? ""), `${path} links /${link}`).toBe(true)
      }
    }
  })

  test("compare.md is dated, sourced, honest, and linked from the page and the agent guide", async () => {
    const all = await files
    const compare = all["compare.md"] ?? ""
    expect(compare).toMatch(/^# Where CodeLoops fits\n\nAs of \d{4}-\d{2}-\d{2}\./)
    expect(compare).not.toContain("{{VERSION}}")
    const sections = compare.split(/^## /m).slice(1)
    const tools = sections.filter((s) => !/^(At a glance|Limits of CodeLoops)/.test(s))
    expect(tools.length).toBeGreaterThanOrEqual(5)
    for (const section of tools) {
      const title = section.split("\n")[0] ?? ""
      expect(section, title).toContain("Choose CodeLoops when")
      if (!title.startsWith("HANDOFF.md")) {
        expect(section, title).toMatch(/does better|do better/)
        expect(section, title).toMatch(/\]\(https:\/\//)
      }
    }
    expect(compare).toContain("## Limits of CodeLoops")
    expect(all["llms.txt"]).toContain("https://codeloops.ai/compare.md")
    expect(all["index.md"]).toContain("https://codeloops.ai/compare.md")
    expect(html).toContain('href="/compare.md"')
  })

  test("the page's fits rows and compare.md name the same tools", async () => {
    const compare = (await files)["compare.md"] ?? ""
    const named = [...html.matchAll(/<h3>[^<]+<span>([^<]+)<\/span><\/h3>/g)].flatMap((m) => (m[1] ?? "").split(", "))
    expect(named.length).toBeGreaterThanOrEqual(8)
    for (const tool of named) expect(compare, tool).toContain(tool)
  })

  test("skill.md is the CLI's skill, and llms-full.txt holds every file", async () => {
    const all = await files
    expect(all["skill.md"]).toBe(skill())
    for (const path of ["llms.txt", "compare.md", "cli.md", "api.md", "signing.md", "skill.md"]) {
      expect(all["llms-full.txt"]).toContain(`<!-- https://codeloops.ai/${path} -->`)
    }
    expect(all["cli.md"]).toContain("## connect\n\n```text\nusage: codeloops connect")
  })

  test("the signing guide's test vector is correct", async () => {
    const guide = (await files)["signing.md"] ?? ""
    const field = (name: string) => guide.match(new RegExp(`^ {4}${name} +([^=\\s]\\S*)`, "m"))?.[1] ?? ""
    const key = parseApiKey(field("apiKey"))
    if (key === undefined) throw new Error("signing.md has no valid apiKey")
    const signature = await signatureFor(key, {
      method: "POST",
      url: "https://api.example.test/v1/sessions?limit=5",
      body: new TextEncoder().encode('{"title":"x"}'),
      timestamp: Number(field("timestamp")),
      nonce: field("nonce"),
    })
    expect(signature).toBe(field("signature"))
  })

  test("the changelog feed parses releases and flags breaking changes", () => {
    const feed = parseChangelog(
      "# Changelog\n\n## 1.2.0: Big one (2026-12-01)\n\n- Added a thing\n  across lines.\n- Breaking: removed X.\n\n## Before 1.0\n\ntext\n",
    )
    expect(feed).toEqual({
      schema: 1,
      tool: "codeloops",
      releases: [
        {
          version: "1.2.0",
          headline: "Big one",
          date: "2026-12-01",
          items: [
            { type: "change", text: "Added a thing across lines." },
            { type: "breaking", text: "Breaking: removed X." },
          ],
        },
      ],
    })
  })

  test("the CSP pins every inline script by hash", () => {
    const csp = headers('<script>document.documentElement.classList.add("js")</script><script src="./a.js"></script>')
    expect(csp).toContain("script-src 'self' 'sha256-")
    expect(csp.match(/sha256-/g)?.length).toBe(1)
    expect(csp).toContain("/*.md\n  Content-Type: text/markdown; charset=utf-8")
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
      expect(built).not.toContain("fonts.googleapis.com")
      expect(built).toContain('href="./fonts/fonts.css"')
      expect(built).toContain('content="https://codeloops.ai/og.png"')
      for (const file of [
        "404.html",
        "llms.txt",
        "llms-full.txt",
        "index.md",
        "compare.md",
        "skill.md",
        "install.sh",
        "_headers",
        "og.png",
      ]) {
        expect(files).toContain(file)
      }
      const css = files.find((f) => f.endsWith(".css")) ?? ""
      expect((await Bun.file(join(dir, css)).text()).length).toBeLessThan(60_000)
      const inline = built.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ""
      const hash = new Bun.CryptoHasher("sha256").update(inline).digest("base64")
      expect(await Bun.file(join(dir, "_headers")).text()).toContain(`'sha256-${hash}'`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
