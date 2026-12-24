import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { argumentsForBuild, homeDefaults, verifyExports } from "../scripts/build-btop.ts"
import { linkedImports } from "../../../tools/linked-imports/programs.ts"
import { describePayloadArchive } from "../../../tools/payloads/archive.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { notices } from "../scripts/notices.ts"
import lock from "../sources.lock.json" with { type: "json" }
import inventory from "./linked.json" with { type: "json" }

test("normal builds and offline raw builds have distinct inputs", () => {
  assert.equal(argumentsForBuild([]).mode, "build")
  assert.equal(argumentsForBuild(["--prepare-only"]).mode, "prepare-only")
  const args = ["--raw-only", "--sysroot", "sdk", "--out", "out/btop.wasm"]
  assert.deepEqual(argumentsForBuild(args), {
    mode: "raw-only",
    sysroot: resolve("sdk"),
    out: resolve("out/btop.wasm"),
  })
  for (const invalid of [
    ["--raw-only"],
    ["--sysroot", "sdk"],
    ["--raw-only", "--out", "out"],
    ["--prepare-only", "--out", "out"],
    args.concat("--prepare-only"),
    ["--sysroots", "sdk"],
    ["--out", "out"],
    ["--publish"],
    ["other"],
  ])
    assert.throws(() => argumentsForBuild(invalid))
})

test("only the CPU and process defaults ship, with byte-identical deterministic packaging", () => {
  const stock = readFileSync(new URL("../config/btop.conf", import.meta.url))
  assert.equal(
    stock.toString(),
    'shown_boxes = "cpu proc"\nproc_mem_bytes = True\nshow_disks = False\nshow_cpu_freq = False\n',
  )
  const bytes = homeDefaults(stock)
  assert.deepEqual(bytes, homeDefaults(stock))
  const { descriptor, files } = describePayloadArchive(bytes, "btop-home-defaults.tgz")
  assert.equal(descriptor.payloadCount, 1)
  assert.equal(descriptor.payloadBytes, 88)
  assert.equal(descriptor.tarBytes, 2048)
  assert.equal(sha256Hex(bytes), "bef21e6715455539d8609444116a0f54fed78a6f025cbd626ea88a36c1ce0e29")
  assert.deepEqual(Array.from(files.keys()), [".config/btop/btop.conf"])
  assert.deepEqual(Buffer.from(files.get(".config/btop/btop.conf")!), stock)
  assert.throws(() => homeDefaults(Buffer.from('shown_boxes = "cpu mem proc"')), /stock/)
})

test("the linked program needs threads and statistics, with no network calls", () => {
  const imports = linkedImports.get("btop-upstream-cxx/btop")
  assert(imports?.includes("runtime_fs.sysinfo"))
  assert(imports?.includes("wasi.thread-spawn"))
  assert(inventory.exports.includes("wasi_thread_start:function"))
  assert(!imports?.some((entry) => entry.startsWith("runtime_net.")))
  const emptyModule = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
  assert.throws(() => verifyExports(emptyModule), /Unexpected btop/)
})

test("bundled formatting and character width data have separate notices", () => {
  const { fmt, widecharwidth, unicode } = lock.upstream.bundled
  assert.equal(fmt.spdx, "MIT")
  assert.equal(fmt.notice, "include/fmt/LICENSE.rst")
  assert.equal(widecharwidth.spdx, "CC0-1.0")
  assert.equal(unicode.spdx, "Unicode-3.0")
  const text = notices()
  assert.match(text, /Apache License/)
  assert.match(text, /fmt 12\.0\.0/)
  for (const file of [
    "btop.txt",
    "fmt.txt",
    "libcxx-LICENSE.TXT",
    "libcxxabi-LICENSE.TXT",
    "libunwind-LICENSE.TXT",
  ]) {
    assert(
      text.includes(readFileSync(new URL("../licenses/" + file, import.meta.url), "utf8")),
      file,
    )
  }
  assert.match(text, /Written in 2018 by ridiculous_fish/)
  assert.match(text, /CC0 1.0 Universal/)
  assert.match(text, /UNICODE LICENSE V3/)
  assert.match(text, /UnicodeData.txt, EastAsianWidth.txt, emoji\/emoji-data.txt/)
})
