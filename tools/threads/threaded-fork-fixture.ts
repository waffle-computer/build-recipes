import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import {
  programOptimizerPath,
  stageProgram,
  WASI_THREADS_TARGET,
  wasiTarget,
  type ProgramPreparation,
  type WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling"

export function stageOrdinaryContinuationFixture(
  raw: string,
  destination: string,
  prepare: ProgramPreparation<WafflifyProcessOperation>,
  optimizerExecutable = programOptimizerPath(resolve(import.meta.dirname, "../.."), process.env),
) {
  execFileSync(optimizerExecutable, [
    resolve(import.meta.dirname, "ordinary-continuation-fixture.wat"),
    "--enable-bulk-memory",
    "--emit-target-features",
    "-o",
    raw,
  ])
  stageProgram(raw, destination, { target: wasiTarget, forkProfile: "continuation" }, undefined, {
    prepare,
    optimizerExecutable,
    emitReferences: false,
  })
}

export function stageThreadedForkFixture(
  raw: string,
  destination: string,
  prepare: ProgramPreparation<WafflifyProcessOperation>,
  optimizerExecutable = programOptimizerPath(resolve(import.meta.dirname, "../.."), process.env),
) {
  execFileSync(optimizerExecutable, [
    resolve(import.meta.dirname, "threaded-fork-fixture.wat"),
    "--enable-threads",
    "--enable-bulk-memory",
    "--emit-target-features",
    "-o",
    raw,
  ])
  stageProgram(
    raw,
    destination,
    { target: WASI_THREADS_TARGET, forkProfile: "continuation" },
    undefined,
    { prepare, optimizerExecutable, emitReferences: false },
  )
}

export function stageThreadedFixture(
  raw: string,
  destination: string,
  prepare: ProgramPreparation<WafflifyProcessOperation>,
  optimizerExecutable = programOptimizerPath(resolve(import.meta.dirname, "../.."), process.env),
) {
  execFileSync(optimizerExecutable, [
    resolve(import.meta.dirname, "threaded-fixture.wat"),
    "--enable-threads",
    "--enable-bulk-memory",
    "--emit-target-features",
    "-o",
    raw,
  ])
  stageProgram(
    raw,
    destination,
    { target: WASI_THREADS_TARGET, threadMaximumPages: 512 },
    undefined,
    { prepare, optimizerExecutable, emitReferences: false },
  )
}
