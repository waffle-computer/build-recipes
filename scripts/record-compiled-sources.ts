import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compiledSourcesPath,
  familyUpstream,
  isCompiledFamily,
  RECORD_DIRECTORY_ENV,
  recordCompiledSources,
} from "../tools/notices/compiled-sources.ts";
import { buildFamilySpecs } from "./build-family-specs.ts";
import { formatFiles } from "./format-files.ts";
import { runTracedBuild } from "./traced-build.ts";

/**
 * Rebuild a family and record which upstream files it compiles, with the notices they carry.
 * Review the diff: a name under `generated` must be a file the build writes, and an empty list there
 * needs the upstream files it is made from. Naming a build step runs that one alone, which is
 * enough when it prepares and compiles the upstream by itself.
 */
async function main(family: string | undefined, stepName: string | undefined): Promise<void> {
  assert.ok(
    family !== undefined && isCompiledFamily(family),
    "Usage: bun scripts/record-compiled-sources.ts <family that builds a C upstream> [build step]",
  );
  const spec = buildFamilySpecs()[family];
  const buildSteps = spec.buildSteps.filter(
    ({ name }) => stepName === undefined || name === stepName,
  );
  assert.ok(buildSteps.length > 0, `${family} has no build step ${stepName}`);
  const directory = mkdtempSync(join(tmpdir(), `waffle-record-${family}-`));
  const recordingSteps = buildSteps.map((step) => ({
    ...step,
    env: { ...step.env, [RECORD_DIRECTORY_ENV]: directory },
  }));
  try {
    const traced = await runTracedBuild({ ...spec, buildSteps: recordingSteps }, [], directory);
    const upstream = familyUpstream(family);
    const { files, generated } = recordCompiledSources(upstream, directory, traced);
    formatFiles([compiledSourcesPath(upstream)]);
    console.log(JSON.stringify({ family, files: files.length, generated }, null, 2));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

await main(process.argv[2], process.argv[3]);
