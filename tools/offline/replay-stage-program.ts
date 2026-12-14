import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { WasiGuestVerification } from "@waffle-os/runtime/tooling"

interface ReplayProgramItem {
  readonly rawWasmPath: string
  readonly destWasmPath: string
  readonly verification: WasiGuestVerification
  readonly producerReceiptPath?: string
  readonly emitSymbols: boolean
}

interface ReplaySpec {
  readonly runtimeDir: string
  readonly programs: readonly ReplayProgramItem[]
}

async function main(): Promise<void> {
  const specPath = process.argv[2]
  assert.ok(specPath, "Usage: replay-stage-program.ts <spec.json>")
  const spec = JSON.parse(readFileSync(resolve(specPath), "utf8")) as ReplaySpec
  const relativeEntry =
    typeof Bun !== "undefined"
      ? "tooling/program/program-build-tools.ts"
      : "dist/tooling/program/program-build-tools.js"
  const toolingEntry = join(spec.runtimeDir, relativeEntry)
  const tooling = (await import(
    pathToFileURL(toolingEntry).href
  )) as typeof import("@waffle-os/runtime/tooling")
  const prepare = await tooling.loadWafflifyPreparation()
  for (const item of spec.programs) {
    mkdirSync(dirname(item.destWasmPath), { recursive: true })
    tooling.stageProgram(
      item.rawWasmPath,
      item.destWasmPath,
      item.verification,
      item.producerReceiptPath,
      {
        prepare,
        emitSymbols: item.emitSymbols,
        emitReferences: false,
      },
    )
  }
}

await main()
