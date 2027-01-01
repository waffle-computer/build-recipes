import assert from "node:assert/strict";
import { LINKED_LIBRARY, recordLibraryNotices } from "../tools/notices/library-notices.ts";

/**
 * Record the notices in the sources of a library every program links: the extracted wasi-libc
 * source release, or the `library` directory of the pinned toolchain's `rust-src` component.
 */
const [name, root] = process.argv.slice(2);
const library = Object.values(LINKED_LIBRARY).find((candidate) => candidate === name);
assert.ok(
  library && root,
  `Usage: bun scripts/record-library-notices.ts <${Object.values(LINKED_LIBRARY).join("|")}> <source directory>`,
);
recordLibraryNotices(library, root);
