import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { distinctNoticeSections, licenseFilesUnder, sourceFilesUnder } from "./compiled-notices.ts"
import { formatNoticeSections } from "./source-notices.ts"
import { FAMILY, RUST_SDK_LIBRARY, type KnownFamily } from "../release-schema.ts"

/**
 * Libraries compiled into programs outside their Cargo or recipe dependency graphs. Each tracks
 * one generated file, `tools/licenses/<name>/notices.txt`, with every license file and notice
 * comment in the library's sources. `SEPARATE_LICENSES` adds the rest.
 */
export const LINKED_LIBRARY = {
  GO_STD: "go-std",
  RUST_STD: "rust-std",
  /** The one that the Rust SDK compiles from its own sources. */
  RUST_SDK_STD: "rust-sdk-std",
  WASI_LIBC: "wasi-libc",
} as const
export type LinkedLibrary = (typeof LINKED_LIBRARY)[keyof typeof LINKED_LIBRARY]

/** Families whose programs Go's own library links to the kernel, with no C library between them. */
const GO_FAMILIES: ReadonlySet<KnownFamily> = new Set([FAMILY.YQ])

/** The library through which a family's programs call the kernel. Every one of them links it. */
export function systemLibrary(
  family: KnownFamily,
): typeof LINKED_LIBRARY.GO_STD | typeof LINKED_LIBRARY.WASI_LIBC {
  return GO_FAMILIES.has(family) ? LINKED_LIBRARY.GO_STD : LINKED_LIBRARY.WASI_LIBC
}

interface SeparateLicense {
  /** File in the library's directory under `tools/licenses`. */
  readonly file: string
  readonly url: string
  readonly sha256: string
}

/** `rust-src` has only the `library` directory. These are in the root of the Rust repository. */
const rustLicenses = (revision: string): readonly SeparateLicense[] => [
  {
    file: "LICENSE-MIT.txt",
    url: `https://raw.githubusercontent.com/rust-lang/rust/${revision}/LICENSE-MIT`,
    sha256: "b71bd43a069ca0641a9ecfe585ca7b3c53b5cc1608f8b68321168698e28b5ea1",
  },
  {
    file: "LICENSES-Unicode-3.0.txt",
    url: `https://raw.githubusercontent.com/rust-lang/rust/${revision}/LICENSES/Unicode-3.0.txt`,
    sha256: "f5062c9a188d81dfe66b56db4182dcf9e4b17c0d9b0d311a8e20b3a1b075c443",
  },
]

/** Licenses that cover a library's code but are not among its sources. */
export const SEPARATE_LICENSES: Readonly<Record<LinkedLibrary, readonly SeparateLicense[]>> = {
  // What tables in Go's library are made from. Go's repository has none of these texts.
  [LINKED_LIBRARY.GO_STD]: [
    {
      // `encoding/xml/xml.go` has the entities of HTML 4. ISO's notice belongs with every copy of them.
      file: "HTMLspecial.ent.txt",
      url: "https://www.w3.org/TR/html4/HTMLspecial.ent",
      sha256: "85e168c5057a0db368d36df1841c87132a5eaca89663cbd86f63b1c192d283d3",
    },
    {
      // `unicode/tables.go`, `strconv/isprint.go`, and `idna`, `bidi` and `norm` in `vendor`.
      file: "Unicode-3.0.txt",
      url: "https://www.unicode.org/license.txt",
      sha256: "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96",
    },
    {
      // `html/entity.go`.
      file: "WHATWG.txt",
      url: "https://raw.githubusercontent.com/whatwg/html/2a1c38ff159196f3039b6578c56355bd6ed11400/LICENSE",
      sha256: "85dc6f5ccb57a6fe8c33d158f9fc8fc7ee5655a5d3db2cdd131c6a3d0f48a864",
    },
  ],
  [LINKED_LIBRARY.WASI_LIBC]: [
    {
      // `wasi-threads/futex.c`, which programs with threads link, has code from Emscripten.
      file: "emscripten-LICENSE.txt",
      url: "https://raw.githubusercontent.com/emscripten-core/emscripten/058a9fff9fa1e48cf3ce184630a3372c28e3fedf/LICENSE",
      sha256: "620a78084fc7ca97c0b5dea9abf891f3ffcadfdbf305276f099c9c4e12fc1d86",
    },
  ],
  [LINKED_LIBRARY.RUST_STD]: rustLicenses("1.98.1"),
  [LINKED_LIBRARY.RUST_SDK_STD]: rustLicenses(RUST_SDK_LIBRARY.commit),
}

export const NOTICES_FILE = "notices.txt"
const VERSION_FILE = "VERSION"

const UNCOMPILED_RUST_SOURCES =
  /(^|\/)(tests?|benches|examples|alloctests|coretests|testcrate|builtins-test|test_helpers|intrinsic-test|stdarch-gen-[^/]+|windows-sys|windows_link)\/|^vendor\/(cc|dlmalloc|foldhash|fortanix-sgx-abi|hermit-abi|moto-rt|r-efi|r-efi-alloc|rand|rand_core|rand_xorshift|shlex|unwinding|vex-sdk|wasip2|wasip3|wit-bindgen)-/

/**
 * Parts of each source tree no WASI build compiles: tests, tools and other platforms, and crates
 * absent from the WASI targets of the Rust distribution.
 */
const UNCOMPILED_SOURCES: Readonly<Record<LinkedLibrary, RegExp>> = {
  [LINKED_LIBRARY.GO_STD]:
    /^(api|doc|lib|misc|pkg|test)\/|^src\/(cmd\/|crypto\/internal\/boring\/LICENSE$)|(^|\/)(_asm|testdata)\/|_test\.go$/,
  [LINKED_LIBRARY.WASI_LIBC]:
    /^(test|tools|scripts|expected)\/|\/(aarch64|arm|i386|loongarch64|m68k|microblaze|mips|mips64|mipsn32|or1k|powerpc|powerpc64|riscv32|riscv64|s390x|sh|x32|x86_64)\//,
  [LINKED_LIBRARY.RUST_STD]: UNCOMPILED_RUST_SOURCES,
  // The SDK replaces `libc` with its own version, which is among the program's crates.
  [LINKED_LIBRARY.RUST_SDK_STD]: new RegExp(
    `${UNCOMPILED_RUST_SOURCES.source}|^vendor/(find-msvc-tools|libc)-`,
  ),
}

// Rust crates offer a choice of licenses. The MIT text alone satisfies it where there is one.
const ALTERNATIVE_TO_MIT = /^(LICENSE-(0BSD|APACHE|ZLIB)(\.md)?|UNLICENSE|COPYING)$/
const MIT_LICENSES = ["LICENSE-MIT", "LICENSE-MIT.md"] as const

export interface LinkedLibraryNotice {
  readonly path: string
  readonly sha256: string
  readonly text: string
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")

function trackedPath(library: LinkedLibrary, name: string): string {
  return resolve(import.meta.dirname, "../licenses", library, name)
}

function trackedNotice(library: LinkedLibrary, name: string): LinkedLibraryNotice {
  const text = readFileSync(trackedPath(library, name), "utf8")
  return { path: name, sha256: sha256(text), text }
}

function separateLicense(library: LinkedLibrary, license: SeparateLicense): LinkedLibraryNotice {
  const notice = trackedNotice(library, license.file)
  assert.equal(
    notice.sha256,
    license.sha256,
    `tools/licenses/${library}/${license.file} differs from ${license.url}`,
  )
  return notice
}

function linkedLibraryNotices(library: LinkedLibrary): LinkedLibraryNotice[] {
  return SEPARATE_LICENSES[library]
    .map((license) => separateLicense(library, license))
    .concat(trackedNotice(library, NOTICES_FILE))
}

function withoutAlternatives(licenses: readonly string[]): string[] {
  const all = new Set(licenses)
  const hasMit = (path: string) => MIT_LICENSES.some((name) => all.has(join(dirname(path), name)))
  return licenses.filter((path) => !(ALTERNATIVE_TO_MIT.test(basename(path)) && hasMit(path)))
}

function noticesInLibrary(library: LinkedLibrary, root: string): string {
  const excluded = UNCOMPILED_SOURCES[library]
  const licenses = licenseFilesUnder(root, excluded)
  const required = library === LINKED_LIBRARY.WASI_LIBC ? licenses : withoutAlternatives(licenses)
  const sections = required.map((path) => ({
    heading: `${library} / ${path}`,
    body: readFileSync(join(root, path), "utf8"),
  }))
  const files = sourceFilesUnder(root, excluded)
  return formatNoticeSections(sections.concat(distinctNoticeSections(library, root, files)))
}

/** Check a library's tracked notices against the sources it was built from. */
export function verifyLibraryNotices(library: LinkedLibrary, root: string): void {
  assert.ok(
    noticesInLibrary(library, root) === trackedNotice(library, NOTICES_FILE).text,
    `The notices in the sources of ${library} changed; run bun scripts/record-library-notices.ts`,
  )
}

/** Rewrite a library's tracked notices from its sources. */
export function recordLibraryNotices(library: LinkedLibrary, root: string): void {
  writeFileSync(trackedPath(library, NOTICES_FILE), noticesInLibrary(library, root))
}

function formatLinkedLibraryNotices(library: LinkedLibrary): string {
  return formatNoticeSections(
    linkedLibraryNotices(library).map(({ path, text: body }) => ({
      heading: `${library} / ${path}`,
      body,
    })),
  )
}

function linkedLibraryNoticePaths(
  library: LinkedLibrary,
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  const ordered = notices.toSorted((a, b) => a.path.localeCompare(b.path))
  const paths = new Set<string>()
  const missing: string[] = []
  for (const { path, text: requiredText } of linkedLibraryNotices(library)) {
    const notice = ordered.find((candidate) => candidate.text.includes(requiredText))
    if (!notice) {
      missing.push(path)
      continue
    }
    paths.add(notice.path)
  }
  assert.equal(
    missing.length,
    0,
    `${context} lacks the ${library} notice for: ${missing.join(" ")}`,
  )
  const orderedPaths = Array.from(paths)
  orderedPaths.sort((a, b) => a.localeCompare(b))
  return orderedPaths
}

/** The notice files with the texts of the library a family's programs call the kernel through. */
export function systemLibraryNoticePaths(
  family: KnownFamily,
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(systemLibrary(family), notices, context)
}

/** The Go release whose library notices are tracked. */
export function goStdVersion(): string {
  return trackedNotice(LINKED_LIBRARY.GO_STD, VERSION_FILE).text.trim()
}

export function goStdNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(LINKED_LIBRARY.GO_STD, notices, context)
}

/** Notices of the library a family's programs call the kernel through. */
export function systemLibraryNotices(family: KnownFamily): string {
  return formatLinkedLibraryNotices(systemLibrary(family))
}

export function wasiLibcLicenseTexts(): readonly LinkedLibraryNotice[] {
  return linkedLibraryNotices(LINKED_LIBRARY.WASI_LIBC)
}

export function wasiLibcNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(LINKED_LIBRARY.WASI_LIBC, notices, context)
}

export function wasiLibcNotices(): string {
  return formatLinkedLibraryNotices(LINKED_LIBRARY.WASI_LIBC)
}

/** The Rust release whose standard-library notices are tracked. */
export function rustStdVersion(): string {
  return trackedNotice(LINKED_LIBRARY.RUST_STD, VERSION_FILE).text.trim()
}

export function rustStdLicenseTexts(): readonly LinkedLibraryNotice[] {
  return linkedLibraryNotices(LINKED_LIBRARY.RUST_STD)
}

export function rustStdNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(LINKED_LIBRARY.RUST_STD, notices, context)
}

/** Notices of the precompiled Rust standard library, which no Cargo dependency graph lists. */
export function rustStdNotices(): string {
  return formatLinkedLibraryNotices(LINKED_LIBRARY.RUST_STD)
}

export function rustSdkStdNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(LINKED_LIBRARY.RUST_SDK_STD, notices, context)
}

/** Notices of the Rust standard library that the Rust SDK builds. */
export function rustSdkStdNotices(): string {
  return formatLinkedLibraryNotices(LINKED_LIBRARY.RUST_SDK_STD)
}
