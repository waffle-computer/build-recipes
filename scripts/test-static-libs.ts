import { resolve } from "node:path";
import type { FamilyBundleGateResult } from "../tools/family-bundle.ts";
import {
  isStaticLibrary,
  isStaticLibraryGroup,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_PACKAGE_DIR,
  type StaticLibrary,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts";
import { hangCaps } from "../packages/static-libs/tests/hang-cap.ts";
import { REPO_ROOT, type GateCommand } from "./build-family-specs.ts";
import {
  LIBRARY_TEST_PART,
  loadLibraryTests,
} from "../packages/static-libs/tests/library-tests.ts";
import { runGate } from "./run-gate/run-gate.ts";

const WASI_TEST_FILE = "tests/static-libs-wasi.test.ts";
/** Lets a test that can still report its own timeout do so first. */
const GATE_MARGIN_MS = 120_000;

function libraryGate(library: StaticLibrary): GateCommand {
  return {
    name: `static-libs:test:wasi:${library}`,
    command: "bun",
    args: ["test", WASI_TEST_FILE],
    cwd: resolve(REPO_ROOT, STATIC_LIBS_PACKAGE_DIR),
    env: { STATIC_LIBS_ONLY: library },
    hangCapMs: hangCaps(library).testMs + GATE_MARGIN_MS,
  };
}

async function libraryGates(library: StaticLibrary): Promise<readonly GateCommand[]> {
  const gate = libraryGate(library);
  const tests = await loadLibraryTests(library);
  if (tests.length === 1) return [gate];
  return tests.map((_, index) => ({
    ...gate,
    name: `${gate.name}:${index + 1}`,
    env: { ...gate.env, [LIBRARY_TEST_PART]: String(index + 1) },
  }));
}

/** One gate per library or part of one, so a Bun crash retry repeats no more than that. */
export async function staticLibraryGates(
  group: StaticLibraryGroup,
  without?: string,
): Promise<readonly GateCommand[]> {
  const libraries = STATIC_LIBRARY_GROUPS[group].filter((library) => library !== without);
  return (await Promise.all(libraries.map(libraryGates))).flat();
}

/** The gate of one part, counted from 1, of a library's tests. */
export async function libraryPartGate(library: StaticLibrary, part: string): Promise<GateCommand> {
  const gates = await libraryGates(library);
  const gate = gates.find(({ env }) => env?.[LIBRARY_TEST_PART] === part);
  if (gate === undefined) throw new Error(`${library} has no test part ${part}`);
  return gate;
}

/** Runs every gate, so one library's failure does not hide another's. */
async function runGates(steps: readonly GateCommand[]): Promise<void> {
  const gates: FamilyBundleGateResult[] = [];
  const failures: unknown[] = [];
  for (const step of steps) {
    await runGate(step, gates).catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw new AggregateError(failures, "Static library gates failed");
}

const WITHOUT = "--without";
const USAGE = `usage: bun scripts/test-static-libs.ts <group> [${WITHOUT} <library>] | <library> <part>`;

export async function selectedGates(argv: readonly string[]): Promise<readonly GateCommand[]> {
  const [name = "", option, value] = argv;
  if (isStaticLibrary(name) && option !== undefined && argv.length === 2) {
    return [await libraryPartGate(name, option)];
  }
  const without = option === WITHOUT ? value : undefined;
  const complete = argv.length === (without === undefined ? 1 : 3);
  if (!isStaticLibraryGroup(name) || !complete) throw new Error(USAGE);
  if (without !== undefined && !isStaticLibrary(without)) throw new Error(USAGE);
  return staticLibraryGates(name, without);
}

if (import.meta.main) await runGates(await selectedGates(process.argv.slice(2)));
