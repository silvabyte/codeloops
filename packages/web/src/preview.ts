// Serves the built landing page from packages/web/dist. Run `bun run build` first.
import { join, normalize } from "node:path"

const dist = join(import.meta.dir, "..", "dist")
const port = Number(process.env.PORT ?? 4778)

const server = Bun.serve({
  port,
  async fetch(request) {
    const path = normalize(decodeURIComponent(new URL(request.url).pathname)).replace(/^(\.\.[/\\])+/, "")
    const file = Bun.file(join(dist, path.endsWith("/") ? `${path}index.html` : path))
    if (await file.exists()) return new Response(file)
    return new Response("Not found", { status: 404 })
  },
})

console.error(`CodeLoops landing page: http://localhost:${server.port}`)
