import type { PreparedReceipt } from "@waffle-os/runtime/programs"

export const CODEX_PATHS = Object.freeze({
  codex: "/usr/bin/codex",
  helper: "/usr/bin/codex-code-mode-host",
})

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
}: {
  codex: C
  helper: H
}) {
  return [
    { ...codex, path: CODEX_PATHS.codex },
    { ...helper, path: CODEX_PATHS.helper },
  ]
}
