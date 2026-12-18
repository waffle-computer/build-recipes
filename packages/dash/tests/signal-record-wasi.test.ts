import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { defineProgramPackage } from "@waffle-os/runtime/programs"
import {
  compileShellTestGuest,
  createShellTestRuntime,
  EXIT_KIND,
  FIXTURE_BUILD_TIMEOUT_MS,
  waffleExitStatus,
} from "../../../scripts/shell-wasi-harness.ts"

const GUEST = "signal-record-guest"

// Programs built with an older wasi-libc keep running on newer runtimes, so a longer signal record
// overwrites the stack of whatever a handler interrupted. In dash that lost a pipeline's output.
test(
  "the runtime's signal record fits the 24 bytes that older programs reserve",
  async () => {
    const scratch = mkdtempSync(resolve(tmpdir(), "waffle-signal-record-"))
    const runtime = createShellTestRuntime()
    try {
      const wasm = resolve(scratch, `${GUEST}.wasm`)
      compileShellTestGuest(resolve(import.meta.dirname, `${GUEST}.c`), wasm)
      const path = `/bin/${GUEST}`
      await runtime.programs.onDemand(
        defineProgramPackage({ name: GUEST, programs: [{ path, wasm: pathToFileURL(wasm) }] }),
      )
      const result = await runtime.run(path, [])
      const text = new TextDecoder()
      expect(text.decode(result.stderr.bytes)).toBe("")
      expect(text.decode(result.stdout.bytes)).toBe(
        "handler: signal 10, 0 words overwritten\nsigtimedwait: signal 12, 0 words overwritten\n",
      )
      expect(waffleExitStatus(result.exit)).toEqual({ kind: EXIT_KIND.EXITED, code: 0 })
    } finally {
      await runtime.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  FIXTURE_BUILD_TIMEOUT_MS,
)
