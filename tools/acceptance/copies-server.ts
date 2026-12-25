import { basename, resolve } from "node:path"

/** Serves a build's files of copies and notes which ones a runtime asks for, because that is what a page would download. */
export interface CopiesServer {
  /** For `loadStagedProgramPackage`. */
  readonly address: (path: string) => string
  /** Their names, each once, in the order of the first request. */
  readonly requested: () => string[]
  readonly stop: () => Promise<void>
}

export function serveCopies(distDir: string): CopiesServer {
  const names = new Set<string>()
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch({ url }) {
      const name = basename(new URL(url).pathname)
      names.add(name)
      return new Response(Bun.file(resolve(distDir, name)))
    },
  })
  return {
    address: (path) => new URL(basename(path), server.url).href,
    requested: () => Array.from(names),
    stop: () => server.stop(true),
  }
}
