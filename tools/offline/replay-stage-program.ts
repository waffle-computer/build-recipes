import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { ProgramOptimizationLevel, WasiGuestVerification } from "@waffle-os/runtime/tooling"
import { packingWithForks } from "../threads/usual-forks.ts"
import type { SingleFilePayloadReplay } from "./config-payload.ts"

interface ReplayProgramItem {
  readonly id: string
  readonly usualForks?: readonly string[]
  readonly rawWasmPath: string
  readonly destWasmPath: string
  readonly verification: WasiGuestVerification
  readonly producerReceiptPath?: string
  readonly emitSymbols: boolean
  readonly optimizationLevel?: ProgramOptimizationLevel
  readonly oneCallerInlineMaxNodes?: number
}

interface ReplaySpec {
  readonly runtimeDir: string
  readonly programs: readonly ReplayProgramItem[]
  readonly payload?: SingleFilePayloadReplay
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
  if (spec.payload) {
    const { source, member, destination } = spec.payload
    const bytes = tooling.createDeterministicTarGz([
      { path: member, bytes: readFileSync(source), mode: 0o644 },
    ])
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, bytes, { flag: "wx" })
  }
  if (!spec.programs.length) return
  const preparation = await tooling.loadWafflifyPreparation()
  const packing = await tooling.loadProgramPacking()
  for (const item of spec.programs) {
    mkdirSync(dirname(item.destWasmPath), { recursive: true })
    tooling.stageProgram(
      item.rawWasmPath,
      item.destWasmPath,
      item.verification,
      item.producerReceiptPath,
      {
        prepare: packingWithForks(packing, preparation, item.id, item.usualForks),
        emitSymbols: item.emitSymbols,
        emitReferences: false,
        optimizationLevel: item.optimizationLevel,
        oneCallerInlineMaxNodes: item.oneCallerInlineMaxNodes,
      },
    )
  }
}

await main()
