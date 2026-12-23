# CodeLoops landing page

A static, scroll-driven story in three scenes: the copy-paste problem, CodeLoops
as the session layer, and a Codex to Claude Code to ChatGPT handoff. After it:
agent-first setup tabs, an animated hand off and pick up demo, self-hosting
commands, a verify block with a with/without comparison, the agents it works
with, where CodeLoops fits next to other tools, limits and status, and
questions. Built with Bun's HTML bundler. No framework and no runtime
dependencies.

## Preview locally

```sh
bun run web:dev        # live dev server with hot reload (prints the URL)
bun run web:build      # static build into packages/web/dist
bun run web:preview    # serve the build at http://localhost:4778 (PORT=... to change)
```

## Deploy

`packages/web/dist` is a plain static site: `index.html` plus hashed JS, CSS,
and SVG files with relative paths, self-hosted fonts in `fonts/`, and the files
agents read. Any static host works; `_headers` (content types and a CSP that
pins the inline script by hash) is the Cloudflare Pages format.

The build also writes:

| File | What it is |
| --- | --- |
| `llms.txt` | The agent guide: install, connect, done means, limits. Source: `agents/llms.txt`. |
| `index.md` | The page as markdown. Source: `agents/index.md`. |
| `skill.md` | The agent skill, from `packages/cli/src/guide.ts`. |
| `cli.md` | Every command's help, from `packages/cli/src/help.ts`. |
| `api.md` | The REST API, rendered from the OpenAPI spec. |
| `signing.md` | Request signing with a test vector. Source: `agents/signing.md`. |
| `compare.md` | Where CodeLoops fits next to other tools, dated, with sources. Source: `agents/compare.md`. |
| `changelog.md`, `changelog.json` | `CHANGELOG.md` and a feed parsed from it. |
| `llms-full.txt` | All of the above in one file. |
| `install.sh` | `scripts/install.sh`. |
| `404.html` | A real 404. With it, Pages stops serving the landing page for unknown paths. |
| `robots.txt`, `sitemap.xml`, `og.png` | Crawling rules (search and agents yes, training no), sitemap, social card. |

`bun run web:dev` serves the page with system fonts; the build adds the
self-hosted ones.

Cloudflare Pages (codeloops.ai deploys automatically on push to `main`; see
[deploy](../../docs/DEPLOY.md#landing-page)). By hand:

```sh
bun run web:build
bunx wrangler pages deploy packages/web/dist --project-name codeloops
```

Other hosts: upload `packages/web/dist` as the site root (Netlify drop, GitHub
Pages, S3 + CloudFront, or `rsync` to any web server). For Git-connected builds,
set the build command to `bun install && bun run web:build` and the output
directory to `packages/web/dist`.

## Code map

| Path | What lives there |
| --- | --- |
| `index.html` | Page markup and all copy. Each story beat has `data-in` and `data-out` scroll positions. |
| `src/story.ts` | Scenes, timeline moments, agents, scraps, and log lines. |
| `src/icons.ts` | Inline SVG brand marks for each agent, from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT). |
| `src/motion.ts` | Pure helpers: eased keyframes, the loop path, typing. Unit tested. |
| `src/main.ts` | Reads scroll progress through the sticky stage and renders each frame. |
| `src/flow.ts` | The hand off and pick up demo: types both agent windows once they scroll into view. |
| `src/typer.ts` | Types a block's lines in order as progress runs 0..1. Shared by the story and the demo. |
| `src/onboard.ts` | Setup tabs (agent, terminal), the name field, copy buttons, and the with/without proof. |
| `src/styles.css` | Visual design. Without JavaScript the story falls back to a stacked page. |
| `agents/` | Hand-written agent docs: `llms.txt`, `index.md`, `compare.md`, `signing.md`. `{{VERSION}}` is filled in. |
| `src/build.ts`, `src/preview.ts` | Static build (page, agent files, headers) and a local server that 404s like Pages. |
| `test/site.test.ts` | Motion math, story timing, copy rules, and a real build. |
| `public/og.png` | 1200x630 social card, made from `brand/svg/codeloops_banner.svg`. |
| `brand/` | Brand masters (`png/` and `svg/`): banner, icon, and logo. Source files only; the build does not ship them. |

To change the story, edit the copy in `index.html` and the timings in
`src/story.ts`. Keep beats ordered and non-overlapping; the tests check it.

To use a brand asset on the page, copy it into `public/` and reference it from
`index.html` (as `public/favicon.svg` is). The bundler only emits files the page
references, so nothing under `brand/` reaches `dist`.
