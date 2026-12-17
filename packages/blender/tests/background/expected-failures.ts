import type { ExpectedFailure } from "./outcome.ts"

/** Upstream tests that fail here, by their CTest name. */
export const EXPECTED_FAILURES: Readonly<Record<string, ExpectedFailure>> = {}
