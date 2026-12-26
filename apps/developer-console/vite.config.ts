import { Buffer } from "node:buffer"
import react from "@vitejs/plugin-react"
import { defaultClientConditions, defineConfig, type Plugin } from "vite"

/**
 * The local edition with reload (`npm run dev:local`, started by `pnpm dev` at the repository root). The local edition
 * talks only to the process that serves its page (`src/edition/local-transport.ts`), which is `mirabase web`. In
 * development Vite serves the page, so this plugin stands between the two: it writes into the page the token of a
 * running `mirabase web` (`MIRABASE_WEB_URL`) and the engine's address, and forwards `/api/…` to it as that server
 * expects to be called (its own Host, no Origin). `mirabase web` serves its page to the browser that opened its
 * one-time link; here that is this plugin, with the cookie `scripts/dev/stack.sh` got for the link
 * (`MIRABASE_WEB_COOKIE`). The API key stays in `mirabase web`; nothing here holds it.
 * Without `MIRABASE_WEB_URL` the plugin does nothing.
 */
function localBackend(webUrl: string | undefined, webCookie: string | undefined, apiUrl: string | undefined): Plugin {
  const DROPPED = new Set(["host", "origin", "referer", "cookie", "connection", "content-length"])
  const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")
  async function token(): Promise<string> {
    const page = await (await fetch(`${webUrl}/`, { headers: { cookie: webCookie ?? "" } })).text()
    const found = /<meta name="mirabase-dashboard-token" content="([0-9a-f]+)"/u.exec(page)
    if (!found?.[1]) throw new Error(`${webUrl} did not serve a page with a token: is mirabase web running there, and is MIRABASE_WEB_COOKIE the cookie of its one-time link?`)
    return found[1]
  }
  return {
    name: "mirabase-local-backend",
    apply: "serve",
    async transformIndexHtml(html) {
      if (!webUrl) return html
      const metas = `<meta name="mirabase-dashboard-token" content="${await token()}"><meta name="mirabase-api-url" content="${escape(apiUrl ?? "")}">`
      return html.replace("</head>", `${metas}</head>`)
    },
    configureServer(server) {
      if (!webUrl) return
      server.middlewares.use(async (request, response, next) => {
        if (!request.url?.startsWith("/api/")) return next()
        try {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(chunk as Buffer)
          const headers = new Headers()
          for (const [name, value] of Object.entries(request.headers)) {
            if (typeof value === "string" && !DROPPED.has(name) && !name.startsWith("sec-fetch-")) headers.set(name, value)
          }
          const method = request.method ?? "GET"
          const answer = await fetch(`${webUrl}${request.url}`, { method, headers, ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }), redirect: "manual" })
          response.statusCode = answer.status
          answer.headers.forEach((value, name) => {
            if (name !== "content-encoding" && name !== "content-length" && name !== "transfer-encoding" && name !== "content-security-policy") response.setHeader(name, value)
          })
          response.end(Buffer.from(await answer.arrayBuffer()))
        } catch (error) {
          response.statusCode = 502
          response.setHeader("content-type", "application/json")
          response.end(JSON.stringify({ error: `mirabase web at ${webUrl} did not answer: ${error instanceof Error ? error.message : String(error)}` }))
        }
      })
    },
  }
}

/**
 * Two builds of one console (`src/edition/types.ts`). `vite build` is the hosted one, into `dist/`. `vite build --mode
 * local` is the one `mirabase web` serves: the `mirabase-local` condition makes `#edition` resolve to the local
 * edition, so nothing of the account system is in the bundle, and it goes to `dist-local/`.
 */
export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === "selfhost" ? [localBackend(process.env.MIRABASE_WEB_URL, process.env.MIRABASE_WEB_COOKIE, process.env.MIRABASE_API_URL)] : [])],
  ...(mode === "selfhost" ? { resolve: { conditions: ["mirabase-local", ...defaultClientConditions] } } : {}),
  build: { target: "es2022", sourcemap: false, ...(mode === "selfhost" ? { outDir: "dist-local" } : {}) },
}))
