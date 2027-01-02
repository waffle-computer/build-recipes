import type { PreparedReceipt } from "@waffle-os/runtime/programs"

export const DEFAULT_BIN = "/usr/bin"

export function codexPaths(bin = DEFAULT_BIN) {
  if (!bin.startsWith("/") || bin.includes(":") || bin.includes("\0"))
    throw new Error("Expected an absolute bin directory")
  const dir = bin.replace(/\/+$/, "")
  return { bin: dir || "/", codex: dir + "/codex", helper: dir + "/codex-code-mode-host" }
}

type Module = { readonly prepared?: PreparedReceipt } & (
  | { readonly wasm: URL; readonly source?: never }
  | {
      readonly source: (signal: AbortSignal) => Promise<Uint8Array | Response>
      readonly wasm?: never
    }
)

/** Keep the caller's loader type. Both entries are loaded on first use. */
export function codexPrograms<C extends Module, H extends Module>({
  codex,
  helper,
  bin,
}: {
  codex: C
  helper: H
  bin?: string
}) {
  const paths = codexPaths(bin)
  return [
    { ...codex, path: paths.codex },
    { ...helper, path: paths.helper },
  ]
}
