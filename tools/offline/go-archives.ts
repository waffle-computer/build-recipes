import type { PinnedUpstreamArchive } from "./upstream-archives.ts"

/** One module as Go's module proxy serves it. */
export interface GoModulePin {
  readonly path: string
  readonly version: string
  readonly spdx: string
  readonly archiveSha256: string
  readonly archiveBytes: number
}

/** The `sources.lock.json` of a Go program: its source, its compiler and every module it links. */
export interface GoSourceLock {
  readonly upstream: {
    readonly name: string
    readonly version: string
    readonly commit: string
    readonly spdx: string
    readonly archive: PinnedUpstreamArchive
  }
  readonly go: {
    readonly version: string
    readonly archive: string
    readonly archiveSha256: string
    readonly archiveBytes: number
  }
  readonly modules: readonly GoModulePin[]
}

const MODULE_PROXY = "https://proxy.golang.org"

/** Where the module's files are below a proxy. Go writes a capital letter as `!` and the small one. */
export function goModuleLocation({ path, version }: GoModulePin): string {
  const escaped = path.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`)
  return `${escaped}/@v/${version}`
}

export function goModuleUrl(module: GoModulePin): string {
  return `${MODULE_PROXY}/${goModuleLocation(module)}.zip`
}
