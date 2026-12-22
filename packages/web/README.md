# CodeLoops landing page

A static, scroll-driven story in three scenes: the copy-paste problem, CodeLoops
as the session layer, and a Codex to Claude Code to ChatGPT handoff. Built with
Bun's HTML bundler. No framework and no runtime dependencies.

## Preview locally

```sh
bun run web:dev        # live dev server with hot reload (prints the URL)
bun run web:build      # static build into packages/web/dist
bun run web:preview    # serve the build at http://localhost:4778 (PORT=... to change)
```

## Deploy

`packages/web/dist` is a plain static site: one `index.html` plus hashed JS, CSS,
and SVG files with relative paths. Any static host works.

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
| `src/styles.css` | Visual design. Without JavaScript the story falls back to a stacked page. |
| `src/build.ts`, `src/preview.ts` | Static build and a local server for the build. |
| `test/site.test.ts` | Motion math, story timing, copy rules, and a real build. |
| `brand/` | Brand masters (`png/` and `svg/`): banner, icon, and logo. Source files only; the build does not ship them. |

To change the story, edit the copy in `index.html` and the timings in
`src/story.ts`. Keep beats ordered and non-overlapping; the tests check it.

To use a brand asset on the page, copy it into `public/` and reference it from
`index.html` (as `public/favicon.svg` is). The bundler only emits files the page
references, so nothing under `brand/` reaches `dist`.
