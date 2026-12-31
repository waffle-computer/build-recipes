import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  compiledSourceNotices,
  compiledSourcesPath,
  readTracedSources,
  recordCompiledSources,
  verifyCompiledNotices,
} from "../../../tools/notices/compiled-sources.ts"
import { pinnedUpstreamArchivesForFamily } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { readStaticLibraryLock, STATIC_LIBRARY } from "../../../tools/static-libraries.ts"
import { compiled, prepareSource, root, upstream } from "../scripts/source.ts"

/** The notices as the recorder writes them, from upstream's source and the files that the tracked list names. */
function recordAgain(source: string): string {
  const directory = mkdtempSync(join(tmpdir(), "file-notices-"))
  try {
    const copy = { ...compiled, directory }
    copyFileSync(compiledSourcesPath(compiled), compiledSourcesPath(copy))
    const { files, generated } = readTracedSources(copy)
    const recordDirectory = join(directory, "record")
    const snapshot = { pin: upstream.archiveSha256, root: source }
    verifyCompiledNotices({ ...copy, recordDirectory }, snapshot)
    const read = files.map((path) => `<source>/${path}`).concat(Object.keys(generated.from))
    recordCompiledSources(copy, recordDirectory, { directories: [], files: read, headers: [] })
    return compiledSourceNotices(copy)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test("the notices of the database ship whole, also after they are recorded again", async () => {
  const source = await prepareSource()
  const magic = (name: string) => readFileSync(join(source, "magic/Magdir", name), "utf8")
  const os9 = magic("os9")
  const start = os9.indexOf("# Copyright (c) 1996 Ignatios Souvatzis.")
  const end = "# ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n"
  const notice = os9.slice(start, os9.indexOf(end) + end.length)
  assert.equal(notice.split("\n").length, 22)
  const tracked = compiledSourceNotices(compiled)
  assert.equal(recordAgain(source), tracked)
  const shipped = readFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), "utf8")
  assert.ok(shipped.includes(tracked))
  assert.ok(tracked.includes(notice))
  for (const [name, holder] of Object.entries({
    biosig: "Copyright (C) 2018 Alois Schloegl",
    compress:
      "Copyright (C) 2003 by Andrew Tridgell.  You may do whatever you want with\n# this file.",
    diff: "Copyright (C) 2001 by Martin Pool.  You may do whatever you want with\n# this file.",
    r: "Copyright (C) 2025 Gert Hulselmans",
  })) {
    assert.ok(magic(name).includes(holder), name)
    assert.ok(tracked.includes(holder), name)
  }
})

test("the offline recipe fetches the release archive and those of the linked libraries", () => {
  const repoRoot = join(root, "../..")
  const libraries = readStaticLibraryLock(repoRoot)
  const archives = pinnedUpstreamArchivesForFamily(FAMILY.FILE, repoRoot)
  const hashes = archives.map(({ sha256 }) => sha256)
  const expected = [
    upstream.archiveSha256,
    libraries[STATIC_LIBRARY.ZLIB].archiveSha256,
    libraries[STATIC_LIBRARY.BZIP2].archiveSha256,
  ]
  assert.deepEqual(hashes.toSorted(), expected.toSorted())
  const { version, archive } = upstream
  assert.equal(archive, `https://astron.com/pub/file/file-${version}.tar.gz`)
})
