// Serves the built landing page from packages/web/dist. Run `bun run build` first.
import { join, normalize } from "node:path"

const dist = join(import.meta.dir, "..", "dist")
const port = Number(process.env.PORT ?? 4778)

const server = Bun.serve({
  port,
  async fetch(request) {
    const path = normalize(decodeURIComponent(new URL(request.url).pathname)).replace(/^(\.\.[/\\])+/, "")
    const file = Bun.file(join(dist, path.endsWith("/") ? `${path}index.html` : path))
    if (await file.exists()) {
      const type = /\.(md)$/.test(path)
        ? "text/markdown; charset=utf-8"
        : /\.(txt|sh)$/.test(path)
          ? "text/plain; charset=utf-8"
          : undefined
      return new Response(file, type === undefined ? {} : { headers: { "content-type": type } })
    }
    // Like Cloudflare Pages with a top-level 404.html: a real 404, never the landing page.
    return new Response(Bun.file(join(dist, "404.html")), { status: 404, headers: { "content-type": "text/html" } })
  },
})

console.error(`CodeLoops landing page: http://localhost:${server.port}`)
