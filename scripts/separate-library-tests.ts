import {
  STATIC_LIBRARY,
  STATIC_LIBRARY_GROUP,
  type StaticLibrary,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts";

/**
 * The library whose test parts have CI jobs of their own, one job for each part. They take 20 to 35
 * minutes one after another, and each uses several CPUs, so two in one job only slow each other
 * down. The job of its group builds it and hands it over as an artifact of the run.
 */
export const SEPARATE_LIBRARY_TESTS = {
  library: STATIC_LIBRARY.OPENEXR,
  group: STATIC_LIBRARY_GROUP.IMAGE,
  parts: [1, 2, 3, 4],
} as const satisfies {
  readonly library: StaticLibrary;
  readonly group: StaticLibraryGroup;
  readonly parts: readonly number[];
};
