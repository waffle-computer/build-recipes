import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  PackedProgramOperation,
  ProgramPreparation,
  WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling";
import { BASH_PROGRAM_ID, GIT_PROGRAM_ID } from "../release-schema.ts";
import { functionNames } from "./function-names.ts";

type Packing = Awaited<
  ReturnType<(typeof import("@waffle-os/runtime/tooling"))["loadProgramPacking"]>
>;

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * The functions that are on the stack when these programs usually fork, as a list of names. Smaller
 * programs that fork need none: they have all their copies inside.
 */
const USUAL_FORK_LISTS: Readonly<Record<string, string>> = {
  [BASH_PROGRAM_ID]: "packages/bash/usual-forks.json",
  [GIT_PROGRAM_ID]: "packages/git-wasi/usual-forks.json",
};

/**
 * The linker and the optimizer number functions that have the same name in the source, and another build gives other
 * numbers. So a list has the name in the source, which stands for all of them.
 */
const NUMBERED_NAME = /_\d+$/;

/** The list of a program, or nothing when it has none. All its copies for `fork` are then in one file. */
export function usualForks(programId: string, repoRoot = REPO_ROOT): readonly string[] | undefined {
  const path = USUAL_FORK_LISTS[programId];
  if (path === undefined) return undefined;
  const names: unknown = JSON.parse(readFileSync(join(repoRoot, path), "utf8"));
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
    throw new Error(`${path} must be a list of function names`);
  }
  const numbered = names.filter((name) => NUMBERED_NAME.test(name));
  if (numbered.length > 0) {
    throw new Error(`${path} names functions by a number that changes: ${numbered.join(", ")}`);
  }
  return names;
}

/** The names in `forks`, and after them the numbered names of the other functions that the source calls the same. */
export function withNumberedForks(
  forks: readonly string[],
  names: readonly string[],
): readonly string[] {
  const listed = new Set(forks);
  const numbered = names.filter(
    (name) => NUMBERED_NAME.test(name) && listed.has(name.replace(NUMBERED_NAME, "")),
  );
  return forks.concat(numbered);
}

/**
 * Prepares and packs a program with the functions in `forks`, if there are any. The build fails when the program doesn't
 * have one of them.
 */
export function packingWithForks(
  packing: Packing,
  preparation: ProgramPreparation<WafflifyProcessOperation>,
  id: string,
  forks: readonly string[] | undefined,
): ProgramPreparation<PackedProgramOperation> {
  if (forks === undefined || forks.length === 0) return packing(preparation, { id });
  return {
    ...packing(preparation, { id, usualForks: forks }),
    prepare(stripped, named) {
      if (named === undefined) throw new Error(`The usual forks of ${id} need its names`);
      const usual = withNumberedForks(forks, functionNames(named));
      const prepared = packing(preparation, { id, usualForks: usual }).prepare(stripped, named);
      const { unknownForks } = prepared.operation.packed;
      if (unknownForks.length > 0) {
        throw new Error(
          `The list of usual forks of ${id} names functions that it doesn't have: ${unknownForks.join(", ")}`,
        );
      }
      return prepared;
    },
  };
}
