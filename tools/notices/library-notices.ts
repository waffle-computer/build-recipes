import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { distinctNoticeSections, licenseFilesUnder, sourceFilesUnder } from "./compiled-notices.ts"
import { formatNoticeSections } from "./source-notices.ts"

/**
 * Libraries compiled into programs outside their Cargo or recipe dependency graphs. Each tracks
 * one generated file, `tools/licenses/<name>/notices.txt`, with every license file and notice
 * comment in the library's sources. The other `.txt` files there are licenses of code the library
 * ported without its notice: wasi-libc's futex wait for threads comes from Emscripten.
 */
export const LINKED_LIBRARY = {
  WASI_LIBC: "wasi-libc",
  RUST_STD: "rust-std",
} as const
export type LinkedLibrary = (typeof LINKED_LIBRARY)[keyof typeof LINKED_LIBRARY]

const NOTICES_FILE = "notices.txt"
const RUST_VERSION_FILE = "VERSION"

/**
 * Parts of each source tree no WASI build compiles: tests, tools and other platforms, and crates
 * absent from the WASI targets of the Rust distribution.
 */
const UNCOMPILED_SOURCES: Readonly<Record<LinkedLibrary, RegExp>> = {
  [LINKED_LIBRARY.WASI_LIBC]:
    /^(test|tools|scripts|expected)\/|\/(aarch64|arm|i386|loongarch64|m68k|microblaze|mips|mips64|mipsn32|or1k|powerpc|powerpc64|riscv32|riscv64|s390x|sh|x32|x86_64)\//,
  [LINKED_LIBRARY.RUST_STD]:
    /(^|\/)(tests?|benches|examples|alloctests|coretests|testcrate|builtins-test|test_helpers|intrinsic-test|stdarch-gen-[^/]+|windows-sys|windows_link)\/|^vendor\/(cc|dlmalloc|foldhash|fortanix-sgx-abi|hermit-abi|moto-rt|r-efi|r-efi-alloc|rand|rand_core|rand_xorshift|shlex|unwinding|vex-sdk|wasip2|wasip3|wit-bindgen)-/,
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

function linkedLibraryNotices(library: LinkedLibrary): LinkedLibraryNotice[] {
  const names = readdirSync(trackedPath(library, ".")).filter((name) => name.endsWith(".txt"))
  return names.toSorted().map((name) => trackedNotice(library, name))
}

function withoutAlternatives(licenses: readonly string[]): string[] {
  const all = new Set(licenses)
  const hasMit = (path: string) => MIT_LICENSES.some((name) => all.has(join(dirname(path), name)))
  return licenses.filter((path) => !(ALTERNATIVE_TO_MIT.test(basename(path)) && hasMit(path)))
}

function noticesInLibrary(library: LinkedLibrary, root: string): string {
  const excluded = UNCOMPILED_SOURCES[library]
  const licenses = licenseFilesUnder(root, excluded)
  const required = library === LINKED_LIBRARY.RUST_STD ? withoutAlternatives(licenses) : licenses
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
  return Array.from(paths).toSorted((a, b) => a.localeCompare(b))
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
  return trackedNotice(LINKED_LIBRARY.RUST_STD, RUST_VERSION_FILE).text.trim()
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
