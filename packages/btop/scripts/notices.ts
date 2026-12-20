import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readWasiLibcPin, runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { checkedText, compiled, packageRoot, upstream } from "./source.ts"

export function notices() {
  const { fmt, widecharwidth, unicode } = upstream.bundled
  const { llvmRevision } = readWasiLibcPin(runtimeBuildInputs().root)
  const width = lock.notices.map(
    ({ file, source, sha256 }) => source + "\n" + checkedText(file, sha256),
  )
  const cxx = Object.entries(lock.cxxNotices).map(
    ([name, hash]) =>
      `## ${name} / LICENSE.TXT\nhttps://github.com/llvm/llvm-project/blob/${llvmRevision}/${name}/LICENSE.TXT\n\n` +
      checkedText(name + "-LICENSE.TXT", hash),
  )
  return [
    `## btop ${upstream.version} — ${upstream.spdx}\n${upstream.archive.url}`,
    checkedText("btop.txt", upstream.licenseSha256),
    `## fmt ${fmt.version} — ${fmt.spdx}`,
    checkedText("fmt.txt", fmt.licenseSha256),
    compiledSourceNotices(compiled),
    `## ${widecharwidth.header} — ${widecharwidth.spdx}\n${widecharwidth.generator}`,
    `Unicode ${unicode.version} — ${unicode.spdx}\n${unicode.data}\n${unicode.files.join(", ")}`,
  ]
    .concat(width, wasiLibcNotices(), cxx)
    .join("\n\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dist = join(packageRoot, "dist")
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, "THIRD_PARTY_NOTICES.txt"), notices())
}
