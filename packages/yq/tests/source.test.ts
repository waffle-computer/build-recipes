import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { goArchive } from "@waffle-os/runtime/tooling"
import { readCompiledSources } from "../../../tools/notices/compiled-sources.ts"
import { goStdVersion } from "../../../tools/notices/library-notices.ts"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { compiled, go, modules, readLicense, root, upstream } from "../scripts/source.ts"
import recording from "./linux-recording.json" with { type: "json" }

const HOST = `${process.platform}-${process.arch}`
/** The lock has the archive of Go for the computers that build releases. */
const PINNED_HOST = "linux-x64"

test("the offline recipe fetches yq, Go and every module", () => {
  const archives = pinnedUpstreamArchivesForFamily(FAMILY.YQ, join(root, "../.."))
  const pins = [upstream.archive.sha256, go.archiveSha256].concat(
    modules.map(({ archiveSha256 }) => archiveSha256),
  )
  assert.deepEqual(
    archives.map(({ sha256 }) => sha256),
    pins,
  )
  assert.equal(
    upstream.archive.url,
    `https://codeload.github.com/mikefarah/yq/tar.gz/${upstream.commit}`,
  )
})

test("upstream compiles without a patch, and the Linux recording is of the same archive", () => {
  assert.deepEqual(upstream.patches, [])
  assert.equal(recording.source, upstream.archive.sha256)
})

test("the tracked notices are of the pinned Go", () => assert.equal(goStdVersion(), go.version))

test("the SDK builds with the pinned Go", { skip: HOST !== PINNED_HOST }, () =>
  assert.deepEqual(goArchive(), { url: go.archive, sha256: go.archiveSha256 }),
)

test("every pinned module is compiled, and no other", () => {
  const folders = readCompiledSources(compiled).files.flatMap(
    (file) => /^modules\/(.+@v[^/]+)\//.exec(file)?.[1] ?? [],
  )
  const compiledModules = Array.from(new Set(folders))
  compiledModules.sort()
  assert.deepEqual(
    compiledModules,
    modules.map(({ path, version }) => `${path}@${version}`).toSorted(),
  )
})

test("the license text is the pinned one", () => {
  assert.match(readLicense(), /The MIT License/)
})
