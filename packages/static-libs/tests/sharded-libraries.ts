import { STATIC_LIBRARY, type StaticLibrary } from "../../../tools/static-libraries.ts"

/**
 * Test files, relative to the package, that split a library's upstream programs into shards and
 * run besides its `test.ts`. Each file is its own process and gate, which bounds the Bun Workers one process creates and lets a
 * Bun crash retry repeat one shard.
 */
export const SHARDED_LIBRARY_TEST_FILES: Readonly<
  Partial<Record<StaticLibrary, readonly string[]>>
> = {
  [STATIC_LIBRARY.ONETBB]: [
    "tests/onetbb/shard-1.test.ts",
    "tests/onetbb/shard-2.test.ts",
    "tests/onetbb/shard-3.test.ts",
    "tests/onetbb/shard-4.test.ts",
    "tests/onetbb/shard-5.test.ts",
    "tests/onetbb/shard-6.test.ts",
  ],
}
