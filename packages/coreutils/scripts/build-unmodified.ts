import { unmodifiedCoreutils } from "../../../tools/program-locales/selection.ts"
import { buildFamilyPrograms, type ProgramBuildOptions } from "./build-family.ts"

/** Builds the commands that run uutils without changes. */
export function buildUnmodified(options: ProgramBuildOptions = {}) {
  buildFamilyPrograms(["-p", "waffle-coreutils-unmodified", "--bins"], unmodifiedCoreutils, options)
}
