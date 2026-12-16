import assert from "node:assert/strict"
import type { LibraryTest } from "../../scripts/recipe.ts"
import { FMT_TESTS } from "./recipe.ts"

/**
 * Upstream cases left out, by program. Each is a platform gap, not an fmt result:
 * - Waffle's wasi-libc accepts any locale name (as musl does) but carries no locale data, so
 *   std::locale("es_ES.UTF-8") and std::locale("be_BY.UTF-8") succeed and still format
 *   weekday and month names in English. The tests treat a successfully created locale as a
 *   localized one.
 * - wasi-libc prints long double through snprintf only when a program links
 *   -lc-printscan-long-double; format_long_double compares fmt against the C library's %Le.
 */
const EXCLUDED_CASES: Readonly<Record<string, readonly string[]>> = {
  "chrono-test": ["chrono_test.weekday", "chrono_test.year_month_day"],
  "xchar-test": ["locale_test.chrono_weekday"],
  "unicode-test": ["unicode_test.legacy_locale"],
  "format-test": ["format_test.format_long_double"],
}

function gtestArgs(program: string): readonly string[] {
  const excluded = EXCLUDED_CASES[program]
  return excluded ? [`--gtest_filter=-${excluded.join(":")}`] : []
}

export default (async ({ run }) => {
  for (const program of FMT_TESTS) {
    const result = await run(program, gtestArgs(program))
    assert.equal(result.code, 0, `${program}: ${new TextDecoder().decode(result.stdout)}`)
  }
}) satisfies LibraryTest
