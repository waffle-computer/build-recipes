import assert from "node:assert/strict"
import { recordsNotice } from "../../../tools/notices/compiled-notices.ts"
import {
  compiledSourceNotices,
  readCompiledSources,
  type CompiledUpstream,
} from "../../../tools/notices/compiled-sources.ts"
import type { LibrarySources } from "../../../tools/notices/library-sources.ts"

/**
 * Fail when a build read or installed an upstream file its list lacks, or wrote a file whose
 * notice is not among the recorded ones.
 */
export function assertLibrarySourcesRecorded(
  upstream: CompiledUpstream,
  { files, inputs, generated }: LibrarySources,
): void {
  const listed = readCompiledSources(upstream)
  const missing = (read: readonly string[], known: readonly string[] = []) => {
    const all = new Set(known)
    return read.filter((path) => !all.has(path))
  }
  assert.deepEqual(
    missing(files, listed.files).concat(missing(inputs, listed.inputs)),
    [],
    `${upstream.name} reads files its list lacks; run ${upstream.recordCommand}`,
  )
  const recorded = compiledSourceNotices(upstream)
  for (const { path, text } of generated) {
    assert.ok(
      recordsNotice(recorded, text),
      `${path} is generated with a notice its sources lack:\n${text}`,
    )
  }
}
