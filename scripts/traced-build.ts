import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  compileTraceEnvironment,
  readCompileTrace,
  type CompileTrace,
} from "../tools/notices/compile-trace.ts";
import type { FamilyBundleGateResult } from "../tools/family-bundle.ts";
import { REPO_ROOT, type FamilyProducerSpec } from "./build-family-specs.ts";
import { runGate } from "./run-gate/run-gate.ts";

/** Headers that come with the toolchain or a shared library, whose notices ship separately. */
function externalRoots(): string[] {
  const sdk = process.env.WASI_SDK_PATH;
  assert.ok(sdk, "WASI_SDK_PATH is required");
  return [
    sdk,
    "/usr",
    resolve(REPO_ROOT, ".build/wasi-libc"),
    resolve(REPO_ROOT, "packages/static-libs/.build"),
  ];
}

/** Run a family's build steps and return what their Clang runs read. */
export async function runTracedBuild(
  spec: FamilyProducerSpec,
  gates: FamilyBundleGateResult[],
  traceDirectory: string,
): Promise<CompileTrace> {
  const trace = compileTraceEnvironment(traceDirectory);
  for (const step of spec.buildSteps) {
    await runGate({ ...step, env: { ...step.env, ...trace } }, gates);
  }
  return readCompileTrace(traceDirectory, externalRoots());
}
