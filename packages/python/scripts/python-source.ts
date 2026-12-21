import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import {
  compiledSourceNotices,
  familyUpstream,
  verifyCompiledNotices,
} from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { PYTHON_UPSTREAM_ARCHIVE } from "../../../tools/payloads/python-descriptor.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import { staticLibraryNotices } from "../../../tools/static-libraries.ts"
import {
  CPYTHON,
  isPrunedLibPath,
  PRUNED_STDLIB_SUBTREES,
  PYTHON_ARGV0,
} from "../src/stdlib-tar.ts"

const repositoryRoot = resolve(import.meta.dirname, "../../..")

export const pythonSource = Object.freeze({
  version: "3.15.2",
  revision: CPYTHON,
  tag: "v3.15.2",
  tagObject: "a4ed3466611d5941876ff91610601eb29543a5ff",
  archiveUrl: PYTHON_UPSTREAM_ARCHIVE.url,
  archiveSha256: PYTHON_UPSTREAM_ARCHIVE.sha256,
  archiveBytes: PYTHON_UPSTREAM_ARCHIVE.bytes,
  argv0: PYTHON_ARGV0,
})

export const SOURCE_RECEIPT_FILE = ".waffle-source"
export const SOURCE_TREE_SCHEMA = "waffle-cpython-source-tree/1"

interface SourceTreeReceipt {
  readonly schema: typeof SOURCE_TREE_SCHEMA
  readonly archiveSha256: string
  readonly treeSha256: string
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function regularFiles(directory: string, prefix = ""): string[] {
  return readdirSync(resolve(directory, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) return regularFiles(directory, name)
      assert.ok(entry.isFile(), `Not a regular file: ${name}`)
      return [name]
    })
    .toSorted()
}

/** Build Python and guest imports can each leave bytecode in the generated module tree. */
export function generatedPythonFiles(directory: string): string[] {
  return regularFiles(directory).filter((file) => !file.split("/").includes("__pycache__"))
}

/** Selected pristine `Lib/` files (relative to `Lib/`), excluding pruned dead/test subtrees. */
export function selectStdlibLibFiles(initialLib: string): string[] {
  return regularFiles(initialLib).filter((file) => !isPrunedLibPath(file))
}

/**
 * Compute a deterministic SHA-256 digest over every regular file in a prepared source tree
 * (excluding `.waffle-source`), rejecting symlinks or non-regular entries.
 */
export function computeSourceTreeDigest(directory: string): string {
  const hash = createHash("sha256")
  hash.update(`${SOURCE_TREE_SCHEMA}\n`)
  const files = regularFiles(directory).filter((entry) => entry !== SOURCE_RECEIPT_FILE)
  for (const relPath of files) {
    const content = readFileSync(resolve(directory, relPath))
    hash.update(`${relPath}\0${content.byteLength}\0${sha256(content)}\n`)
  }
  return hash.digest("hex")
}

function parseSourceTreeReceipt(raw: string): SourceTreeReceipt {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error("Stale or legacy CPython source receipt; expected JSON tree manifest")
  }
  assert.ok(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "Invalid CPython source receipt object",
  )
  const record = parsed as Record<string, unknown>
  assert.equal(record.schema, SOURCE_TREE_SCHEMA, "Unexpected CPython source receipt schema")
  assert.equal(
    record.archiveSha256,
    pythonSource.archiveSha256,
    "Stale or mismatched CPython source receipt archiveSha256",
  )
  assert.ok(
    typeof record.treeSha256 === "string" && /^[0-9a-f]{64}$/.test(record.treeSha256),
    "Invalid CPython source receipt treeSha256",
  )
  return {
    schema: SOURCE_TREE_SCHEMA,
    archiveSha256: pythonSource.archiveSha256,
    treeSha256: record.treeSha256,
  }
}

export function verifyPythonSource(root: string, source: string): void {
  const receipt: unknown = JSON.parse(
    readFileSync(resolve(root, "third-party/cpython/provenance.json"), "utf8"),
  )
  assert.ok(receipt && typeof receipt === "object" && "sourceCorrespondence" in receipt)
  assert.deepEqual(
    "appliedPatches" in receipt ? receipt.appliedPatches : undefined,
    [],
    "Unmodified upstream CPython must not record private source patches",
  )
  assert.ok(receipt.sourceCorrespondence && typeof receipt.sourceCorrespondence === "object")
  for (const [path, hash] of Object.entries(receipt.sourceCorrespondence)) {
    assert.equal(sha256(readFileSync(resolve(source, path))), hash, path)
  }
  assert.match(
    readFileSync(resolve(source, "Include/patchlevel.h"), "utf8"),
    /#define PY_VERSION\s+"3\.15\.2"/,
  )
}

export async function readOrDownloadPythonArchive(): Promise<Uint8Array> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) {
    return readPinnedUpstreamArchive(archiveDir, PYTHON_UPSTREAM_ARCHIVE)
  }
  const response = await fetch(pythonSource.archiveUrl)
  assert.ok(response.ok, `CPython download failed: ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.byteLength, pythonSource.archiveBytes, "CPython archive byte length")
  assert.equal(sha256(bytes), pythonSource.archiveSha256, "CPython archive SHA-256")
  return bytes
}

export function preparedPythonSourceDir(packageRoot: string): string {
  return resolve(packageRoot, ".sources/cpython")
}

/**
 * Extract and verify the pinned CPython source tree into `<packageRoot>/.sources/cpython`.
 * Always validates the configured offline archive first when `WAFFLE_UPSTREAM_ARCHIVE_DIR` is
 * set, and verifies the complete file tree digest before reusing an existing extraction.
 */
export async function ensurePreparedPythonSource(packageRoot: string): Promise<string> {
  const archiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const verifiedOfflineArchive =
    archiveDir !== undefined
      ? readPinnedUpstreamArchive(archiveDir, PYTHON_UPSTREAM_ARCHIVE)
      : undefined
  const target = preparedPythonSourceDir(packageRoot)
  const receiptPath = resolve(target, SOURCE_RECEIPT_FILE)
  if (existsSync(receiptPath)) {
    const receipt = parseSourceTreeReceipt(readFileSync(receiptPath, "utf8"))
    const actualTreeSha256 = computeSourceTreeDigest(target)
    assert.equal(
      actualTreeSha256,
      receipt.treeSha256,
      `Prepared CPython source tree modified on disk (${actualTreeSha256} !== ${receipt.treeSha256})`,
    )
    verifyPythonSource(packageRoot, target)
    return target
  }
  assert.ok(!existsSync(target), `Unverified CPython source directory: ${target}`)
  const archiveBytes = verifiedOfflineArchive ?? (await readOrDownloadPythonArchive())
  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  const scratch = mkdtempSync(resolve(parent, ".cpython-extract-"))
  try {
    const archivePath = resolve(scratch, "source.tar.xz")
    const unpacked = resolve(scratch, "source")
    writeFileSync(archivePath, archiveBytes, { flag: "wx" })
    mkdirSync(unpacked)
    execFileSync("tar", ["-xJf", archivePath, "--strip-components=1", "-C", unpacked])
    verifyPythonSource(packageRoot, unpacked)
    const treeSha256 = computeSourceTreeDigest(unpacked)
    const receipt: SourceTreeReceipt = {
      schema: SOURCE_TREE_SCHEMA,
      archiveSha256: pythonSource.archiveSha256,
      treeSha256,
    }
    writeFileSync(resolve(unpacked, SOURCE_RECEIPT_FILE), `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: "wx",
    })
    renameSync(unpacked, target)
    return target
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** The prepared source, once its recorded notices match it. Every build starts here. */
export async function verifiedPythonSource(packageRoot: string): Promise<string> {
  const root = await ensurePreparedPythonSource(packageRoot)
  verifyCompiledNotices(familyUpstream(FAMILY.PYTHON), { pin: pythonSource.archiveSha256, root })
  return root
}

export async function preparePythonSource(
  root: string,
  work: string,
): Promise<{ readonly source: string; readonly initialLib: string }> {
  const prepared = await verifiedPythonSource(root)
  const source = resolve(work, "source")
  assert.ok(!existsSync(source), `Use a fresh Python work directory: ${source}`)
  mkdirSync(work, { recursive: true })
  cpSync(prepared, source, { recursive: true, errorOnExist: true, force: false })
  rmSync(resolve(source, SOURCE_RECEIPT_FILE), { force: true })
  verifyPythonSource(root, source)
  const initialLib = resolve(work, "initial-Lib")
  cpSync(resolve(source, "Lib"), initialLib, { recursive: true, errorOnExist: true, force: false })
  return { source, initialLib }
}

const NOTICES_SCRIPT = String.raw`
import hashlib,json,pathlib,re,sys,zipfile
source=pathlib.Path(sys.argv[1]); output=pathlib.Path(sys.argv[2])
payload=json.loads(sys.stdin.read())
records=[]; sections=["# CPython 3.15.2 and selected standard library notices\n"]
def include(name,data):
    records.append({"path":name,"bytes":len(data),"sha256":hashlib.sha256(data).hexdigest()})
    sections.append("## "+name+"\n\n"+data.decode("utf-8",errors="replace")+"\n")
for name in ["LICENSE","Doc/license.rst"]:
    include(name,(source/name).read_bytes())
include("compiled-notices.txt",payload["compiledNotices"].encode("utf-8"))
def wheel_notices(path,relative):
    with zipfile.ZipFile(path) as wheel:
        for name in sorted(wheel.namelist()):
            if name.endswith("/"): continue
            if not re.search(r"(^|/)(licenses?|copying|notice|authors)([./_-]|$)|\.dist-info/METADATA$",name,re.I): continue
            include(relative+"!"+name,wheel.read(name))
lib_root=source/"Lib"
for rel in payload["selectedLibFiles"]:
    path=lib_root/rel
    relative="Lib/"+rel
    if re.search(r"(^|/)(license|copying|notice)([./_-]|$)",relative,re.I):
        include(relative,path.read_bytes())
    elif path.suffix in [".py",".txt",".rst"]:
        data=path.read_bytes()
        if re.search(rb"SPDX-License-Identifier|Permission is hereby granted|Redistribution and use|Licensed under|Copyright.*(?:reserved|permission)",data,re.I):
            include(relative,data)
    if path.suffix == ".whl": wheel_notices(path,relative)
pruned=", ".join("Lib/"+name for name in payload["prunedSubtrees"])
scope=f"Selected initial Lib (excluding {pruned}; retaining Lib/unittest and Lib/ensurepip), embedded notices and bundled pip wheel. Embedded notices also remain in the staged payload."
output.mkdir(parents=True,exist_ok=True)
(output/"python.NOTICES.txt").write_text("\n".join(sections))
(output/"python-licenses.json").write_text(json.dumps({"source":"5e58eaad7c58df58dfa8ea549c87996e01dd1077","scope":scope,"files":records},indent=2)+"\n")
`

export function pythonNotices(source: string, output: string): void {
  const payload = JSON.stringify({
    compiledNotices: compiledSourceNotices(familyUpstream(FAMILY.PYTHON)),
    selectedLibFiles: selectStdlibLibFiles(resolve(source, "Lib")),
    prunedSubtrees: PRUNED_STDLIB_SUBTREES,
  })
  execFileSync("python3", ["-c", NOTICES_SCRIPT, source, output], {
    input: payload,
    stdio: ["pipe", "inherit", "inherit"],
  })
}

/** CPython and standard library notices, then those of the static libraries and wasi-libc. */
export function combinedPythonNotices(cpythonNotices: string): string {
  return [cpythonNotices.trimEnd()]
    .concat(staticLibraryNotices(repositoryRoot, FAMILY.PYTHON), wasiLibcNotices())
    .join("\n\n")
}

/**
 * Write the canonical combined `THIRD_PARTY_NOTICES.txt` (CPython + stdlib + static libraries + wasi-libc)
 * into `distDir` from the prepared CPython source tree, without mutating producer receipts.
 */
export function writeCombinedPythonNotices(source: string, distDir: string): void {
  const scratch = mkdtempSync(resolve(dirname(distDir), ".python-notices-"))
  try {
    pythonNotices(source, scratch)
    const cpythonText = readFileSync(resolve(scratch, "python.NOTICES.txt"), "utf8")
    mkdirSync(distDir, { recursive: true })
    writeFileSync(resolve(distDir, "THIRD_PARTY_NOTICES.txt"), combinedPythonNotices(cpythonText))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
