import { loadWafflifyPreparation, type WafflifyProcessOperation } from "@waffle-os/runtime/tooling"

const preparation = await loadWafflifyPreparation()

/** Prepare stripped fixture bytes using the installed runtime's Wafflify Wasm preparation. */
export function preparedFixture(stripped: Uint8Array): {
  readonly bytes: Uint8Array
  readonly operation: WafflifyProcessOperation
} {
  return preparation.prepare(stripped)
}
