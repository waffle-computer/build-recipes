import assert from "node:assert/strict"
import { recordsNotice } from "../../../tools/notices/compiled-notices.ts"
import {
  compiledSourceNotices,
  readCompiledSources,
  type CompiledUpstream,
} from "../../../tools/notices/compiled-sources.ts"
import type { LibrarySources } from "../../../tools/notices/library-sources.ts"

/**
 * Fail when a build compiled or installed an upstream file its list lacks, or wrote a file whose
 * notice is not among the recorded ones.
 */
export function assertLibrarySourcesRecorded(
  upstream: CompiledUpstream,
  { files, generated }: LibrarySources,
): void {
  const listed = new Set(readCompiledSources(upstream).files)
  assert.deepEqual(
    files.filter((path) => !listed.has(path)),
    [],
    `${upstream.name} compiles files its list lacks; run ${upstream.recordCommand}`,
  )
  const recorded = compiledSourceNotices(upstream)
  for (const { path, text } of generated) {
    assert.ok(
      recordsNotice(recorded, text),
      `${path} is generated with a notice its sources lack:\n${text}`,
    )
  }
}
