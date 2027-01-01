import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { goArchive, goBuildEnvironment, installGo } from "@waffle-os/runtime/tooling"
import { licenseFilesUnder } from "../../../tools/notices/compiled-notices.ts"
import {
  readCompiledSources,
  verifyCompiledNotices,
  type CompiledSources,
  type CompiledUpstream,
} from "../../../tools/notices/compiled-sources.ts"
import { LINKED_LIBRARY, verifyLibraryNotices } from "../../../tools/notices/library-notices.ts"
import { licenseFilesCovering } from "../../../tools/notices/license-files.ts"
import { ensureCachedArchive } from "../../../tools/offline/archive-download.ts"
import { goModuleLocation, type GoModulePin } from "../../../tools/offline/go-archives.ts"
import {
  cachedUpstreamArchiveFilename,
  goModuleArchive,
  pinnedArchive,
  upstreamArchiveCacheDir,
  type PinnedUpstreamArchive,
} from "../../../tools/offline/upstream-archives.ts"
import { extractPinnedSource } from "../../../tools/pinned-source.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { readPinnedUpstreamArchive, sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import lock from "../sources.lock.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "..")
export const { upstream, go, modules, notices } = lock
export const compiled: CompiledUpstream = {
  name: FAMILY.YQ,
  directory: root,
  recordCommand: "node packages/yq/scripts/build-yq.ts --record",
}

/** Digest of every pin: what is compiled changes only with it. */
const pin = sha256Hex(Buffer.from(JSON.stringify(lock)))
const sources = join(root, ".sources", pin)
const program = join(sources, FAMILY.YQ)
const proxy = join(sources, "proxy")
/** Prints every file of the program and its modules that Go compiles, one on each line. */
const COMPILED_FILES =
  '{{if not .Standard}}{{$folder := .Dir}}{{range .GoFiles}}{{$folder}}/{{.}}{{"\\n"}}{{end}}{{end}}'
/**
 * The data that tables of these modules are generated from. go-textseg has Unicode's license beside it,
 * which is below the compiled files and not above them.
 */
const TABLE_DATA: Readonly<Record<string, readonly string[]>> = {
  "github.com/apparentlymart/go-textseg/v17": [
    "textseg/internal/charprops/ucd/DerivedCoreProperties.txt",
    "textseg/internal/charprops/ucd/auxiliary/GraphemeBreakProperty.txt",
    "textseg/internal/charprops/ucd/emoji/emoji-data.txt",
  ],
  "github.com/hashicorp/hcl/v2": ["hclsyntax/unicode_derived.rl"],
}
/** go-json has Go's own tests in this folder, under Go's license. */
const TEST_FOLDER = /(^|\/)stdtest\//
/** `unzip` ends with this when the archive has no such file. */
const UNZIP_NO_MATCH = 11

export interface PreparedYq {
  readonly program: string
  /** The variables with which `go` builds for Waffle, from the pinned archives alone. */
  readonly env: NodeJS.ProcessEnv
}

function readPinnedLicense(file: string, digest: string) {
  const bytes = readFileSync(join(root, "licenses", file))
  assert.equal(sha256Hex(bytes), digest, `Changed license: ${file}`)
  return bytes.toString("utf8")
}

export const readLicense = () => readPinnedLicense("LICENSE.yq", upstream.licenseSha256)

/**
 * The licenses of code and data that yq and its modules have from elsewhere and name without a license
 * text, each with the compiled files it applies to.
 */
export function separateNotices() {
  return notices.map(({ file, source, sha256, spdx, covers }) =>
    [
      `## ${file} (${spdx})\n${source}`,
      `Parts of these files are under this license:\n${covers.join("\n")}`,
      readPinnedLicense(file, sha256),
    ].join("\n\n"),
  )
}

/** The file of a pinned archive, from WAFFLE_UPSTREAM_ARCHIVE_DIR when set. */
async function archiveFile(archive: PinnedUpstreamArchive) {
  const directory = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (directory === undefined) {
    const cache = upstreamArchiveCacheDir(resolve(root, "../.."), FAMILY.YQ)
    return (await ensureCachedArchive(archive, cache)).path
  }
  readPinnedUpstreamArchive(directory, archive)
  return resolve(directory, cachedUpstreamArchiveFilename(archive.sha256))
}

/** The module's `go.mod`. Go's proxy writes one line for a module without, and `go.sum` has its hash. */
function moduleFile({ path, version }: GoModulePin, archive: string) {
  const { error, status, stdout } = spawnSync("unzip", ["-p", archive, `${path}@${version}/go.mod`])
  if (error) throw error
  if (status === UNZIP_NO_MATCH) return `module ${path}\n`
  assert.equal(status, 0, `unzip ended with ${status} for ${path}`)
  return stdout
}

/** Lays a module out the way Go's module proxy serves it, so `go` needs no network. */
async function serveModule(module: GoModulePin) {
  const archive = await archiveFile(goModuleArchive(module))
  const location = join(proxy, goModuleLocation(module))
  mkdirSync(dirname(location), { recursive: true })
  copyFileSync(archive, `${location}.zip`)
  writeFileSync(`${location}.mod`, moduleFile(module, archive))
}

/** The pinned archive is the one for Linux on x64. The SDK downloads Go for any other computer. */
async function pinnedGo() {
  if (goArchive().sha256 !== go.archiveSha256) return undefined
  return archiveFile(pinnedArchive(go.version, go))
}

async function goEnvironment() {
  const sdk = await installGo({ directory: join(sources, "go"), archive: await pinnedGo() })
  verifyLibraryNotices(LINKED_LIBRARY.GO_STD, sdk.goroot)
  return goBuildEnvironment(sdk, {
    PATH: process.env.PATH,
    HOME: sources,
    TMPDIR: process.env.TMPDIR,
    GOCACHE: join(sources, "cache"),
    GOFLAGS: "-modcacherw",
    GOMODCACHE: join(sources, "modules"),
    GOPROXY: pathToFileURL(proxy).href,
    // go.sum has the hash of every module.
    GOSUMDB: "off",
  })
}

/** Paths inside of `sources`. */
function compiledFiles({ program: cwd, env }: PreparedYq) {
  const output = execFileSync("go", ["list", "-deps", "-f", COMPILED_FILES, "."], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  })
  const files = output.split("\n").filter((line) => line !== "")
  return files.map((file) => relative(sources, file)).toSorted()
}

const moduleFolder = ({ path, version }: Pick<GoModulePin, "path" | "version">) =>
  `modules/${path}@${version}`

/** A license below the compiled files can be that of a table, as with go-textseg. Nobody else looks there. */
function verifyModuleLicenses({ files, inputs }: Pick<CompiledSources, "files" | "inputs">) {
  const covering = new Set(licenseFilesCovering(sources, files.concat(inputs ?? [])))
  const found = modules.flatMap((module) => {
    const folder = moduleFolder(module)
    return licenseFilesUnder(join(sources, folder), TEST_FOLDER).map((file) => join(folder, file))
  })
  assert.deepEqual(
    found.filter((file) => !covering.has(file)),
    [],
    "These licenses cover files that compiled ones may be generated from",
  )
}

/** Files that compiled ones are generated from, as paths inside of `sources`. */
function generatorInputs() {
  return modules.flatMap((module) =>
    (TABLE_DATA[module.path] ?? []).map((file) => `${moduleFolder(module)}/${file}`),
  )
}

/** Unpacks the program, Go and the modules. */
export async function unpackSource() {
  const [env] = await Promise.all([
    goEnvironment(),
    extractPinnedSource(upstream, program, (source) =>
      assert.equal(readFileSync(join(source, "LICENSE"), "utf8"), readLicense()),
    ),
    ...modules.map(serveModule),
  ])
  const prepared: PreparedYq = { program, env }
  const listed = {
    pin,
    root: sources,
    files: compiledFiles(prepared),
    inputs: generatorInputs(),
  }
  return { prepared, listed }
}

/** The unpacked source, when the tracked list and notices are those of the files Go compiles. */
export async function prepareSource() {
  const { prepared, listed } = await unpackSource()
  verifyCompiledNotices(compiled, listed)
  verifyModuleLicenses(listed)
  const { files, inputs } = readCompiledSources(compiled)
  assert.deepEqual(
    [listed.files, listed.inputs],
    [files, inputs],
    `yq compiles other files than its list has; run ${compiled.recordCommand}`,
  )
  return prepared
}
