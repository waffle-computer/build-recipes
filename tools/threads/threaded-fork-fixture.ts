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
import { findLinkedRoute } from "../linked-artifacts.ts"
import { BTOP_PROGRAM_ID } from "../release-schema.ts"

const btopRoute = findLinkedRoute(BTOP_PROGRAM_ID, BTOP_PROGRAM_ID, WASI_THREADS_TARGET)!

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

/** Keeps the functions' names, which the list of usual forks of Git needs. */
export function stageThreadedForkFixture(
  raw: string,
  destination: string,
  prepare: ProgramPreparation<WafflifyProcessOperation>,
  optimizerExecutable = programOptimizerPath(resolve(import.meta.dirname, "../.."), process.env),
) {
  execFileSync(optimizerExecutable, [
    resolve(import.meta.dirname, "threaded-fork-fixture.wat"),
    "-g",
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

/** Stages a program with threads as btop, whose memory must be linked with the limit of its route. */
export function stageThreadedFixture(
  raw: string,
  destination: string,
  prepare: ProgramPreparation<WafflifyProcessOperation>,
  optimizerExecutable = programOptimizerPath(resolve(import.meta.dirname, "../.."), process.env),
  linkedMaximumPages = btopRoute.threadMaximumPages,
) {
  const input = `(module
    (import "env" "memory" (memory 2 ${linkedMaximumPages} shared))
    (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
    (export "memory" (memory 0))
    (func (export "_start") (drop (call $spawn (i32.const 0))))
    (func (export "wasi_thread_start") (param i32 i32)))`
  execFileSync(
    optimizerExecutable,
    ["-", "--enable-threads", "--enable-bulk-memory", "--emit-target-features", "-o", raw],
    { input },
  )
  const { target, threadMaximumPages } = btopRoute
  stageProgram(raw, destination, { target, threadMaximumPages }, undefined, {
    prepare,
    optimizerExecutable,
    emitReferences: false,
  })
}
