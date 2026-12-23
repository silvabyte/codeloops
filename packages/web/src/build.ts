// Builds the static site into packages/web/dist: the landing page, plus the
// files agents read (llms.txt, markdown twins, the skill, the CLI and API
// references, the changelog feed, install.sh), a real 404, and host headers.
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CodeLoopsApi, VERSION } from "@codeloops/api"
import { OpenApi } from "effect/http-api"

import { skill } from "../../cli/src/guide.ts"
import { COMMAND_NAMES, commandHelp, HELP } from "../../cli/src/help.ts"
import { renderApiMarkdown } from "../../server/src/apidocs.ts"

const root = join(import.meta.dir, "..")
const repo = join(root, "..", "..")
export const outdir = join(root, "dist")
export const SITE = "https://codeloops.ai"

const fill = (text: string): string => text.replaceAll("{{VERSION}}", VERSION)

/** The CLI reference: the overview, then every command's focused help. */
export const cliMarkdown = (): string =>
  [
    `# codeloops CLI ${VERSION}`,
    "",
    "```text",
    HELP.trimEnd(),
    "```",
    "",
    ...COMMAND_NAMES.flatMap((name) => [`## ${name}`, "", "```text", (commandHelp(name) ?? "").trimEnd(), "```", ""]),
  ].join("\n")

export interface ChangelogRelease {
  readonly version: string
  readonly headline: string
  readonly date: string | null
  readonly items: Array<{ readonly type: "breaking" | "change"; readonly text: string }>
}

/** CHANGELOG.md as data. Releases are "## <version>: <headline> (<date or unreleased>)". */
export const parseChangelog = (markdown: string): { schema: 1; tool: "codeloops"; releases: ChangelogRelease[] } => {
  const releases: ChangelogRelease[] = []
  for (const section of markdown.split(/^## /m).slice(1)) {
    const [heading = "", ...body] = section.split("\n")
    const match = heading.match(/^(\d+\.\d+\.\d+\S*): (.+?) \(([^)]+)\)$/)
    if (match === null) continue
    const [, version = "", headline = "", when = ""] = match
    const items: ChangelogRelease["items"] = []
    for (const line of body) {
      if (line.startsWith("- ")) items.push({ type: "change", text: line.slice(2) })
      else if (line.startsWith("  ") && items.length > 0) {
        const last = items.pop()
        if (last !== undefined) items.push({ ...last, text: `${last.text} ${line.trim()}` })
      }
    }
    releases.push({
      version,
      headline,
      date: /^\d{4}-\d{2}-\d{2}$/.test(when) ? when : null,
      items: items.map((item) => (/\bBreaking\b/.test(item.text) ? { ...item, type: "breaking" } : item)),
    })
  }
  return { schema: 1, tool: "codeloops", releases }
}

const NOT_FOUND = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>Not found: CodeLoops</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #dce1e4; color: #2a2a2a;
        font: 18px/1.5 "Helvetica Neue", Arial, sans-serif; }
      main { max-width: 36rem; padding: 2rem; }
      h1 { font-size: 2.5rem; margin: 0 0 0.5rem; }
      a { color: #2b3cf0; }
      code { font-family: ui-monospace, Menlo, monospace; }
    </style>
  </head>
  <body>
    <main>
      <h1>Nothing here.</h1>
      <p>This page does not exist. Agents: start at <a href="/llms.txt"><code>/llms.txt</code></a>.</p>
      <p><a href="/">Back to CodeLoops</a></p>
    </main>
  </body>
</html>
`

const ROBOTS = `# Search and agents reading on a user's behalf are welcome. No training.
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

Sitemap: ${SITE}/sitemap.xml
`

/** Files listed in the sitemap, besides the home page. */
const DOCS = [
  "llms.txt",
  "llms-full.txt",
  "index.md",
  "compare.md",
  "cli.md",
  "api.md",
  "skill.md",
  "signing.md",
  "changelog.md",
]

const sitemap = (): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${["", ...DOCS].map((path) => `  <url><loc>${SITE}/${path}</loc></url>`).join("\n")}
</urlset>
`

/** Self-hosted fonts: [family, package, weight]. Latin subset, woff2 only. */
const FONTS = [
  ["JetBrains Mono", "jetbrains-mono", 400],
  ["JetBrains Mono", "jetbrains-mono", 600],
  ["Schibsted Grotesk", "schibsted-grotesk", 400],
  ["Schibsted Grotesk", "schibsted-grotesk", 500],
  ["Schibsted Grotesk", "schibsted-grotesk", 700],
  ["Schibsted Grotesk", "schibsted-grotesk", 800],
] as const

const fontFile = (pkg: string, weight: number) => `${pkg}-latin-${weight}-normal.woff2`

/**
 * Copy the fonts into dist/fonts and link them from the page. Bun's bundler
 * inlines CSS font URLs as base64, which would put every weight in the CSS.
 */
const addFonts = async (target: string, html: string): Promise<string> => {
  await mkdir(join(target, "fonts"), { recursive: true })
  const faces: string[] = []
  for (const [family, pkg, weight] of FONTS) {
    const file = fontFile(pkg, weight)
    await copyFile(Bun.resolveSync(`@fontsource/${pkg}/files/${file}`, root), join(target, "fonts", file))
    faces.push(
      `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url("./${file}") format("woff2")}`,
    )
  }
  await writeFile(join(target, "fonts", "fonts.css"), `${faces.join("\n")}\n`)
  const link = '<link rel="stylesheet" href="./fonts/fonts.css">'
  return html.replace(/<link rel="stylesheet"/, `${link}<link rel="stylesheet"`)
}

const sha256Base64 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("base64")

/** Cloudflare Pages headers: content types for the agent files, and a CSP that pins the page's inline scripts. */
export const headers = (html: string): string => {
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "")
  const scripts = inline.map((body) => `'sha256-${sha256Base64(body)}'`).join(" ")
  const csp = [
    "default-src 'self'",
    `script-src 'self'${scripts === "" ? "" : ` ${scripts}`}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ")
  const type = (pattern: string, value: string) => `${pattern}\n  Content-Type: ${value}\n`
  return [
    `/*\n  Content-Security-Policy: ${csp}\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  Permissions-Policy: camera=(), microphone=(), geolocation=()\n`,
    type("/*.md", "text/markdown; charset=utf-8"),
    type("/llms.txt", "text/plain; charset=utf-8"),
    type("/llms-full.txt", "text/plain; charset=utf-8"),
    type("/install.sh", "text/plain; charset=utf-8"),
    type("/changelog.json", "application/json; charset=utf-8"),
  ].join("\n")
}

/** The agent-facing files, by path. Shared by the build and the tests. */
export const agentFiles = async (): Promise<Record<string, string>> => {
  const read = (path: string) => readFile(path, "utf8")
  const changelog = await read(join(repo, "CHANGELOG.md"))
  const files: Record<string, string> = {
    "llms.txt": fill(await read(join(root, "agents", "llms.txt"))),
    "index.md": fill(await read(join(root, "agents", "index.md"))),
    "compare.md": fill(await read(join(root, "agents", "compare.md"))),
    "signing.md": await read(join(root, "agents", "signing.md")),
    "skill.md": skill(),
    "cli.md": cliMarkdown(),
    "api.md": renderApiMarkdown(OpenApi.fromApi(CodeLoopsApi)),
    "changelog.md": changelog,
    "changelog.json": `${JSON.stringify(parseChangelog(changelog), null, 2)}\n`,
  }
  files["llms-full.txt"] = DOCS.filter((path) => path !== "llms-full.txt")
    .map((path) => `<!-- ${SITE}/${path} -->\n\n${files[path] ?? ""}`)
    .join("\n\n")
  return files
}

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
  for (const [path, body] of Object.entries(await agentFiles())) {
    await writeFile(join(target, path), body)
  }
  const html = await addFonts(target, await readFile(join(target, "index.html"), "utf8"))
  await writeFile(join(target, "index.html"), html)
  await writeFile(join(target, "404.html"), NOT_FOUND)
  await writeFile(join(target, "robots.txt"), ROBOTS)
  await writeFile(join(target, "sitemap.xml"), sitemap())
  await writeFile(join(target, "_headers"), headers(html))
  await copyFile(join(repo, "scripts", "install.sh"), join(target, "install.sh"))
  await copyFile(join(root, "public", "og.png"), join(target, "og.png"))
  return result
}

if (import.meta.main) {
  const result = await buildSite()
  for (const output of result.outputs) console.error(`${output.path.replace(`${root}/`, "")}  ${output.size} B`)
  console.error("plus agent files, 404.html, robots.txt, sitemap.xml, _headers, install.sh, og.png")
}
