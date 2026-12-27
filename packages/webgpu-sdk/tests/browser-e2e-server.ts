import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { waffle } from "@waffle-os/runtime/vite"
import { build } from "vite"
import { webGpuE2eServerPort } from "./chromium-webgpu-adapter.ts"

const SHELL_HTML =
  '<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>'
const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
} as const

/** Use the same plugin as an application so the runtime owns its Worker URLs and lazy chunks. */
export async function serveGpuPage(root: string, fixtures: Readonly<Record<string, Blob>>) {
  const outDir = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "gpu-page-"))
  const cleanup = () => rmSync(outDir, { recursive: true, force: true })
  try {
    await build({
      root,
      configFile: false,
      publicDir: false,
      logLevel: "error",
      plugins: [waffle()],
      build: {
        outDir,
        target: "esnext",
        rolldownOptions: {
          input: join(root, "browser-e2e-page.ts"),
          output: { entryFileNames: "app.js" },
        },
      },
    })
    const routes = new Map(Object.entries(fixtures))
    routes.set("/", new Blob([SHELL_HTML], { type: "text/html; charset=utf-8" }))
    for (const file of readdirSync(outDir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue
      const path = join(file.parentPath, file.name)
      routes.set(path.slice(outDir.length), Bun.file(path))
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: webGpuE2eServerPort(),
      fetch(request) {
        const body = routes.get(new URL(request.url).pathname)
        if (!body) return new Response("Not Found", { status: 404 })
        return new Response(body, { headers: ISOLATION_HEADERS })
      },
    })
    return {
      url: server.url.href,
      close: () => server.stop(true).finally(cleanup),
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
