import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import test, { type TestContext } from "node:test"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import {
  guestImportSignature,
  runtimeBuildInputs,
  stagedProgramFiles,
  validatePreparedProgram,
  type WasiGuestVerification,
} from "@waffle-os/runtime/tooling"
import { linkedImports } from "../../../tools/linked-imports/programs.ts"
import {
  createReceiptedWasiRecipe,
  expectedCLinkFlags,
  expectedCompileFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts"
import {
  BUILD_DIRECTORY,
  BUILD_PREFIX,
  GENERATED_DIRECTORY,
  STDLIB_DIRECTORY,
} from "../src/stdlib-tar.ts"
import { producerFixture } from "../tests/stdlib-fixture.ts"
import {
  buildPythonProducerReceiptObject,
  compilePythonWasi,
  familyRecipe,
  familyTargetRoot,
  logicalPythonRecipeSteps,
  portableToolchainIdentity,
  pythonGuestVerification,
  pythonHostRunnerTemplate,
  pythonStartupRouteId,
  repositoryRoot,
  resolveNodeRunner,
  stagePythonArtifact,
  stagePythonPayload,
  validatePythonPayload,
  withPythonWorkspace,
} from "./build-python.ts"
import {
  SOURCE_RECEIPT_FILE,
  SOURCE_TREE_SCHEMA,
  computeSourceTreeDigest,
  ensurePreparedPythonSource,
  pythonNotices,
  pythonSource,
  regularFiles,
  sha256,
  verifyPythonSource,
} from "./python-source.ts"
import { PATCH_LIST, sourcePatches } from "./source-patches.ts"
import {
  isPrunedLibPath,
  PRUNED_STDLIB_SUBTREES,
  selectedLibPathsHash,
  STDLIB_SELECTED_PATHS_SHA256,
} from "./stdlib.ts"
import {
  mapPythonLibraries,
  pythonLibraryConfigureEnv,
  type PythonLibraryPrefixes,
} from "./static-libraries.ts"
import { cappedWasiFixture } from "./wasi-artifact-fixture.ts"

/** Where the build runs the interpreter that it has linked. */
const BUILT = `/${BUILD_PREFIX}/python.wasm`

function wasmInteger(value: number): number[] {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return bytes
}

function wasmText(value: string): number[] {
  const encoded = Array.from(new TextEncoder().encode(value))
  return wasmInteger(encoded.length).concat(encoded)
}

function wasmSection(kind: number, body: readonly number[]): number[] {
  return [kind].concat(wasmInteger(body.length), body)
}

function wasmFunctionBody(instructions: readonly number[]): number[] {
  const body = [0].concat(instructions, [0x0b])
  return wasmInteger(body.length).concat(body)
}

function profileFixture(omitPrefix?: string): Buffer {
  const calls = linkedImports
    .get(`${pythonStartupRouteId}/python`)!
    .filter((name) => !omitPrefix || !name.startsWith(omitPrefix))
  const count = calls.length
  const types = wasmInteger(count + 1).concat([0x60, 0, 0])
  const imports = wasmInteger(count)
  for (const [index, call] of calls.entries()) {
    const [namespace, name] = call.split(".")
    const sig = guestImportSignature(namespace!, name!)
    assert.ok(sig, call)
    types.push(0x60, sig.params.length, ...sig.params, sig.results.length, ...sig.results)
    imports.push(...wasmText(namespace!), ...wasmText(name!), 0, ...wasmInteger(index + 1))
  }
  const functions = [2, 0, 0]
  const memory = [1, 1].concat(wasmInteger(257), wasmInteger(4096))
  // Python's stack: 16 MiB at the start of memory, and the data right behind it.
  const stackEnd = [0x41, 0x80, 0x80, 0x80, 0x08, 0x0b]
  const globals = [1, 0x7f, 1].concat(stackEnd)
  const data = [1, 0].concat(stackEnd, [1, 1])
  const exports = [2].concat(
    wasmText("_start"),
    [0],
    wasmInteger(count),
    wasmText("memory"),
    [2, 0],
  )
  const prestat = calls.indexOf("wasi_snapshot_preview1.fd_prestat_get")
  const fdstat = calls.indexOf("wasi_snapshot_preview1.fd_fdstat_get")
  const probe = (index: number) => [0x41, 3, 0x41, 0, 0x10].concat(wasmInteger(index), 0x1a)
  const exit = calls.indexOf("wasi_snapshot_preview1.proc_exit")
  const code = [2].concat(
    wasmFunctionBody([0x10].concat(wasmInteger(count + 1), [0x41, 7, 0x10], wasmInteger(exit))),
    wasmFunctionBody(probe(prestat).concat(probe(fdstat))),
  )
  const names = [4].concat(
    wasmInteger(fdstat),
    wasmText("__wasi_fd_fdstat_get"),
    wasmInteger(prestat),
    wasmText("__wasi_fd_prestat_get"),
    wasmInteger(count),
    wasmText("_start"),
    wasmInteger(count + 1),
    wasmText("__wasilibc_populate_preopens"),
  )
  return Buffer.from(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      wasmSection(1, types),
      wasmSection(2, imports),
      wasmSection(3, functions),
      wasmSection(5, memory),
      wasmSection(6, globals),
      wasmSection(7, exports),
      wasmSection(10, code),
      wasmSection(11, data),
      wasmSection(0, wasmText("name").concat(wasmSection(1, names))),
    ),
  )
}

function fixture(context: TestContext) {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "python-build-test-"))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const put = (name: string, bytes: string | Uint8Array) => {
    const path = resolve(directory, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  put("initial-Lib/os.py", "# source os\n")
  put("initial-Lib/empty.py", "")
  put("initial-Lib/unittest/__init__.py", "# retained unittest\n")
  put("initial-Lib/ensurepip/_bundled/example.whl", "retained wheel bytes")
  put("initial-Lib/zoneinfo/__init__.py", "# retained zoneinfo\n")
  put("initial-Lib/test/test_example.py", "# pruned test\n")
  put("initial-Lib/idlelib/idle.py", "# pruned idlelib\n")
  put("initial-Lib/tkinter/__init__.py", "# pruned tkinter\n")
  put("initial-Lib/turtledemo/__main__.py", "# pruned turtledemo\n")
  put("host/pybuilddir.txt", "build/lib.wasi-wasm32-3.15")
  put(
    "host/build/lib.wasi-wasm32-3.15/_sysconfigdata__wasi_wasm32.py",
    "build_time_vars = {'MACHDEP': 'wasi'}\n",
  )
  put("host/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi_wasm32.json", '{"MACHDEP":"wasi"}')
  put("host/build/lib.wasi-wasm32-3.15/_missing_stdlib_info.py", "missing = ()\n")
  put("host/build/lib.wasi-wasm32-3.15/build-details.json", '{"source":"actual-generated-file"}')
  const output = resolve(directory, "artifact")
  mkdirSync(output)
  stagePythonPayload(resolve(directory, "initial-Lib"), resolve(directory, "host"), output, {
    verifyComplete: false,
  })
  return { directory, output, put }
}

test("CPython uses the installed SDK helper with explicit repo and family roots", () => {
  assert.equal(familyRecipe.root, repositoryRoot)
  assert.equal(familyRecipe.waffle, runtimeBuildInputs().root)
  assert.equal(familyTargetRoot, resolve(import.meta.dirname, "../.build/python"))
  const source = readFileSync(new URL("./build-python.ts", import.meta.url), "utf8")
  assert.match(source, /wasiSysrootCommand\(recipe\)/)
  assert.match(source, /wasiBuildConfiguration\(recipe, pythonLinkOptions\)/)
  assert.match(
    source,
    /const pythonLinkOptions = \{ profile: true, sockets: true, locks: true \} as const/,
  )
  assert.match(source, /verifyLinkedInventoryArtifacts/)
  assert.doesNotMatch(source, /esbuild|packages\/waffle/)
})

function fakeLibraries(root: string): PythonLibraryPrefixes {
  return mapPythonLibraries((library) => `${root}/${library}/prefix`)
}

const libraryVariables = Object.keys(pythonLibraryConfigureEnv(fakeLibraries("")))

/** How a build that links `<library>` install prefixes configures CPython. */
const logicalLibraryEnv = {
  ZLIB_CFLAGS: "-I<zlib>/include",
  ZLIB_LIBS: "-L<zlib>/lib <zlib>/lib/libz.a",
  BZIP2_CFLAGS: "-I<bzip2>/include",
  BZIP2_LIBS: "-L<bzip2>/lib <bzip2>/lib/libbz2.a",
  LIBSQLITE3_CFLAGS: "-I<sqlite>/include",
  LIBSQLITE3_LIBS: "-L<sqlite>/lib <sqlite>/lib/libsqlite3.a",
}

test("logical recipe normalization produces identical receipts across different scratch roots", () => {
  const firstConfig = {
    sdk: "/tmp/root-a/wasi-sdk",
    sysroot: "/tmp/root-a/sysroot",
    processObject: "/tmp/root-a/sysroot/lib/waffle-process.o",
    socketsObject: "/tmp/root-a/sysroot/lib/waffle-sockets.o",
    locksObject: "/tmp/root-a/sysroot/lib/waffle-locks.o",
    libraries: fakeLibraries("/tmp/root-a"),
    cFlags: ["-mllvm"],
    cLinkFlags: [],
  }
  const secondConfig = {
    sdk: "/var/tmp/root-b/wasi-sdk",
    sysroot: "/var/tmp/root-b/sysroot",
    processObject: "/var/tmp/root-b/sysroot/lib/waffle-process.o",
    socketsObject: "/var/tmp/root-b/sysroot/lib/waffle-sockets.o",
    locksObject: "/var/tmp/root-b/sysroot/lib/waffle-locks.o",
    libraries: fakeLibraries("/var/tmp/root-b"),
    cFlags: ["-mllvm"],
    cLinkFlags: [],
  }
  const makeSteps = (cfg: typeof firstConfig) => [
    {
      args: ["configure-host", "--host-runner", pythonHostRunnerTemplate()],
      env: {
        CFLAGS: `--sysroot=${cfg.sysroot} -Oz`,
        CPPFLAGS: `--sysroot=${cfg.sysroot}`,
        LDFLAGS: `--sysroot=${cfg.sysroot} ${cfg.processObject} ${cfg.socketsObject} ${cfg.locksObject}`,
        ...pythonLibraryConfigureEnv(cfg.libraries),
      },
    },
  ]
  const normalizedA = logicalPythonRecipeSteps(makeSteps(firstConfig), firstConfig)
  const normalizedB = logicalPythonRecipeSteps(makeSteps(secondConfig), secondConfig)
  assert.deepEqual(normalizedA, normalizedB)
  assert.ok(!JSON.stringify(normalizedA).includes("/tmp/root-a"))
  assert.ok(!JSON.stringify(normalizedA).includes(import.meta.dirname))
  assert.ok(JSON.stringify(normalizedA).includes("<python-host>"))
  assert.ok(JSON.stringify(normalizedA).includes("<sysroot>"))
  assert.deepEqual(normalizedA[0]?.flags, {
    CFLAGS: "--sysroot=<sysroot> -Oz",
    CPPFLAGS: "--sysroot=<sysroot>",
    LDFLAGS: "--sysroot=<sysroot> <waffle-process.o> <waffle-sockets.o> <waffle-locks.o>",
    ...logicalLibraryEnv,
  })
})

test("official build stages link the shared Waffle objects, run pythoninfo on Waffle, and cap memory", async (context) => {
  const wasiFixture = createReceiptedWasiRecipe({
    env: {
      PATH: "/tools",
      CFLAGS: "foreign flags",
      LDFLAGS: "foreign link flags",
    },
    extraLibraries: [
      "libwasi-emulated-signal.a",
      "libwasi-emulated-getpid.a",
      "libwasi-emulated-process-clocks.a",
    ],
  })
  context.after(wasiFixture.cleanup)
  const calls: Array<{
    command: string
    args: readonly string[]
    cwd: string | undefined
    env: NodeJS.ProcessEnv
  }> = []
  const verified: Array<{ path: string; options: WasiGuestVerification | undefined }> = []
  const inventoryChecks: Array<{
    artifacts: ReadonlyArray<{ readonly routeId: string; readonly wasmPath: string }>
    options: { readonly sdk?: string } | undefined
  }> = []
  const work = resolve(wasiFixture.root, "work")
  const result = await compilePythonWasi(work, {
    recipe: wasiFixture.recipe,
    prepare: async () => ({ source: "/src", initialLib: "/src/Lib" }),
    libraries: async () => mapPythonLibraries((library) => `<${library}>`),
    execute(command, args, options) {
      calls.push({ command, args, cwd: options.cwd, env: options.env })
    },
    verifier(path, options) {
      verified.push({ path, options })
    },
    verifyInventory(artifacts, options) {
      inventoryChecks.push({ artifacts, options })
    },
  })
  assert.equal(result.guest, "/src/cross-build/wasm32-wasip1/python.wasm")
  assert.equal(calls.length, 8)
  assert.equal(calls[0]?.command, "python3")
  assert.equal(calls[1]?.command, "flock")
  const steps = calls.slice(2)
  assert.deepEqual(
    steps.map((step) => step.args[3]),
    [
      "configure-build-python",
      "make-build-python",
      "pythoninfo-build",
      "configure-host",
      "make-host",
      "pythoninfo-host",
    ],
  )
  for (const step of steps) {
    assert.equal(step.command, "python3")
    assert.equal(step.cwd, "/src")
    assert.deepEqual(step.args.slice(0, 3), ["-X", "cpu_count=2", "Platforms/WASI"])
    const stageArgs = step.args.slice(3)
    assert.equal(step.env.WASI_SDK_PATH, wasiFixture.sdk)
    assert.equal(step.env.PATH, "/tools")
    assert.doesNotMatch(stageArgs.join(" "), /pthread|emscripten|import-memory|--wasi-sdk/)
    if (stageArgs[0] !== "configure-host") {
      assert.equal(step.env.CFLAGS, undefined)
      assert.equal(step.env.CPPFLAGS, undefined)
      assert.equal(step.env.LDFLAGS, undefined)
      for (const name of libraryVariables) assert.equal(step.env[name], undefined)
      continue
    }
    assert.deepEqual(stageArgs, [
      "configure-host",
      "--host-runner",
      pythonHostRunnerTemplate(),
      "--",
      "--config-cache",
      "--enable-ipv6",
      "--disable-test-modules",
      "CONFIG_SITE=../../Platforms/WASI/config.site-wasm32-wasi ../../../config.site-waffle",
      "ac_cv_func_wait3=no",
      "ac_cv_func_wait4=no",
      "ac_cv_func_forkpty=no",
      "ac_cv_lib_util_forkpty=no",
      "ac_cv_lib_bsd_forkpty=no",
    ])
    assert.equal(
      stageArgs[2],
      `${resolveNodeRunner().executable} ${resolve(import.meta.dirname, "python-host.ts")} {CHECKOUT} {ARGV0}`,
    )
    assert.deepEqual(
      Object.fromEntries(libraryVariables.map((name) => [name, step.env[name]])),
      logicalLibraryEnv,
    )
    const optimized = `--target=wasm32-wasip1 --sysroot=${wasiFixture.config.sysroot} -Oz -flto`
    assert.equal(step.env.CFLAGS, `${optimized} ${expectedCompileFlags.join(" ")}`)
    assert.equal(
      step.env.CPPFLAGS,
      `--target=wasm32-wasip1 --sysroot=${wasiFixture.config.sysroot}`,
    )
    assert.equal(
      step.env.LDFLAGS,
      `${optimized} -Wl,--max-memory=268435456 ${[wasiFixture.config.processObject, wasiFixture.config.socketsObject, wasiFixture.config.locksObject].concat(expectedCLinkFlags).join(" ")}`,
    )
  }
  assert.deepEqual(verified, [
    { path: result.guest, options: pythonGuestVerification(wasiFixture.sdk) },
  ])
  assert.deepEqual(pythonGuestVerification(wasiFixture.sdk).requiredImports, [
    "runtime_proc.process_id",
    "runtime_fs.getcwd",
    "runtime_fs.fd_lock",
    "runtime_fs.sysinfo",
    "runtime_net.socket",
    "runtime_net.sendto",
  ])
  assert.deepEqual(inventoryChecks, [
    {
      artifacts: [{ routeId: pythonStartupRouteId, wasmPath: result.guest }],
      options: { sdk: wasiFixture.sdk },
    },
  ])
})

test("archive prunes dead/test subtrees while keeping empty files, retained stdlib, wheels and generated tree", (context) => {
  const { directory, output } = fixture(context)
  const { files, descriptor } = validatePythonPayload(output)
  assert.equal(descriptor.payloadFiles, 9)
  assert.equal(files.get(`${STDLIB_DIRECTORY}/empty.py`)?.length, 0)
  assert.ok(files.has(`${STDLIB_DIRECTORY}/unittest/__init__.py`))
  assert.ok(files.has(`${STDLIB_DIRECTORY}/ensurepip/_bundled/example.whl`))
  assert.ok(files.has(`${STDLIB_DIRECTORY}/zoneinfo/__init__.py`))
  for (const subtree of PRUNED_STDLIB_SUBTREES) {
    assert.ok(
      !Array.from(files.keys()).some((path) => path.startsWith(`${STDLIB_DIRECTORY}/${subtree}/`)),
      `Expected ${subtree}/ to be pruned`,
    )
  }
  assert.ok(existsSync(resolve(directory, "initial-Lib/test/test_example.py")))
  for (const [path, bytes] of files) {
    const original = path
      .replace(GENERATED_DIRECTORY, `host/${BUILD_DIRECTORY}`)
      .replace(STDLIB_DIRECTORY, "initial-Lib")
    assert.equal(sha256(bytes), sha256(readFileSync(resolve(directory, original))))
  }
})

test("pythonNotices scans only the canonical selected stdlib inventory", (context) => {
  const { directory, put } = fixture(context)
  const source = resolve(directory, "notice-src")
  const noticesOut = resolve(directory, "notices-out")
  put("notice-src/LICENSE", "CPython license\n")
  put("notice-src/Doc/license.rst", "CPython doc license\n")
  put("notice-src/Lib/kept_mod.py", "# SPDX-License-Identifier: MIT\n")
  put("notice-src/Lib/test/test_mod.py", "# SPDX-License-Identifier: MIT\n")
  put("notice-src/Lib/idlelib/CREDITS.txt", "SPDX-License-Identifier: MIT\n")
  put("notice-src/Lib/tkinter/NOTICE.txt", "SPDX-License-Identifier: MIT\n")
  put("notice-src/Lib/turtledemo/NOTICE.txt", "SPDX-License-Identifier: MIT\n")
  const wheelBuild = spawnSync(
    "python3",
    [
      "-c",
      `import pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
for rel, member in [
    ("Lib/ensurepip/_bundled/pip-test-py3-none-any.whl", "pip-test.dist-info/LICENSE"),
    ("Lib/test/wheeldata/setuptools-test-py3-none-any.whl", "setuptools-test.dist-info/LICENSE"),
]:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target, "w") as zf:
        zf.writestr(member, "Wheel license text\\n")`,
      source,
    ],
    { encoding: "utf8" },
  )
  assert.equal(wheelBuild.status, 0, wheelBuild.stderr)
  pythonNotices(source, noticesOut)
  const manifest = JSON.parse(
    readFileSync(resolve(noticesOut, "python-licenses.json"), "utf8"),
  ) as { readonly files: ReadonlyArray<{ readonly path: string }> }
  const paths = manifest.files.map((entry) => entry.path)
  assert.ok(paths.includes("Lib/kept_mod.py"))
  assert.ok(
    paths.includes("Lib/ensurepip/_bundled/pip-test-py3-none-any.whl!pip-test.dist-info/LICENSE"),
  )
  for (const subtree of PRUNED_STDLIB_SUBTREES) {
    assert.ok(
      !paths.some((path) => path.startsWith(`Lib/${subtree}/`)),
      `Pruned Lib/${subtree}/ leaked into notices`,
    )
  }
})

test("generated bytecode caches never change the stdlib archive", (context) => {
  const { directory, output, put } = fixture(context)
  const cache = "host/build/lib.wasi-wasm32-3.15/__pycache__"
  put(`${cache}/_missing_stdlib_info.cpython-315.pyc`, "guest bytecode")
  put(`${cache}/_sysconfigdata__wasi_wasm32-wasi.cpython-315.pyc`, "build bytecode")
  const warm = resolve(directory, "warm")
  mkdirSync(warm)
  stagePythonPayload(resolve(directory, "initial-Lib"), resolve(directory, "host"), warm, {
    verifyComplete: false,
  })
  const { files, descriptor } = validatePythonPayload(warm)
  assert.ok(files.has(`${GENERATED_DIRECTORY}/_missing_stdlib_info.py`))
  assert.deepEqual(descriptor, validatePythonPayload(output).descriptor)
})

test("the stdlib archive names no folder of the build machine", (context) => {
  const { directory, put } = fixture(context)
  const name = "_sysconfigdata__wasi_wasm32.py"
  const stage = (value: string, output: string, logicalPaths?: (text: string) => string) => {
    put(`host/${BUILD_DIRECTORY}/${name}`, `build_time_vars = {'VALUE': '${value}'}\n`)
    const target = resolve(directory, output)
    mkdirSync(target)
    stagePythonPayload(resolve(directory, "initial-Lib"), resolve(directory, "host"), target, {
      verifyComplete: false,
      logicalPaths,
    })
    const bytes = validatePythonPayload(target).files.get(`${GENERATED_DIRECTORY}/${name}`)
    return Buffer.from(bytes ?? []).toString("utf8")
  }
  const leaks = [
    "/srv/sdk/bin/clang",
    "-O2 -L/srv/zlib/lib -lz",
    "--sysroot=/srv/sysroot -O2",
    "CONFIG_SITE=../../upstream /srv/config.site-waffle",
  ]
  for (const [index, leak] of leaks.entries()) {
    assert.throws(() => stage(leak, `leak-${index}`), /path of the build machine: \/srv\//)
  }
  const kept = "/usr/local/lib -I../../Include <sysroot>/lib /cross-build/wasm32-wasip1/python.wasm"
  assert.match(stage(kept, "kept"), new RegExp(kept.replaceAll(".", "\\.")))
  assert.match(
    stage("/srv/sdk/bin/clang", "named", (text) => text.replaceAll("/srv/sdk", "<wasi-sdk>")),
    /'<wasi-sdk>\/bin\/clang'/,
  )
})

test("missing or redirected generated sysconfig files fail before an archive can be published", (context) => {
  const { directory, put } = fixture(context)
  put("host/pybuilddir.txt", "../../outside")
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "bad"),
        { verifyComplete: false },
      ),
    /pybuilddir/,
  )
  put("host/pybuilddir.txt", "build/lib.wasi-wasm32-3.15")
  rmSync(resolve(directory, "host/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi_wasm32.json"))
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "missing"),
        { verifyComplete: false },
      ),
    /sysconfig JSON/,
  )
})

test("stagePythonPayload enforces the complete pinned selected Lib path inventory by default", (context) => {
  const { directory } = fixture(context)
  const manifest = JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../third-party/cpython/selected-stdlib.json"),
      "utf8",
    ),
  ) as { readonly sha256: string; readonly files: readonly string[] }
  assert.equal(manifest.sha256, STDLIB_SELECTED_PATHS_SHA256)
  assert.equal(selectedLibPathsHash(manifest.files), STDLIB_SELECTED_PATHS_SHA256)
  assert.deepEqual(
    manifest.files.filter((file) => isPrunedLibPath(file)),
    [],
  )
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "incomplete"),
      ),
    /Selected CPython stdlib Lib file count/,
  )
})

test("the producer refuses symbolic links in the initial library", (context) => {
  const { directory } = fixture(context)
  const lib = resolve(directory, "initial-Lib")
  symlinkSync(resolve(lib, "os.py"), resolve(lib, "linked.py"))
  assert.throws(
    () =>
      stagePythonPayload(lib, resolve(directory, "host"), resolve(directory, "bad"), {
        verifyComplete: false,
      }),
    /Not a regular file/,
  )
})

function createDisassemblerStub(context: TestContext): string {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const sdk = mkdtempSync(resolve(parent, "python-build-sdk-"))
  context.after(() => rmSync(sdk, { recursive: true, force: true }))
  mkdirSync(resolve(sdk, "bin"), { recursive: true })
  const objdump = resolve(sdk, "bin/llvm-objdump")
  writeFileSync(
    objdump,
    `#!/usr/bin/env node
const { readFileSync } = process.getBuiltinModule("node:fs");
const [flag, path] = process.argv.slice(2);
if (flag !== "--disassemble-symbols=__wasilibc_populate_preopens") process.exit(0);
const module = new WebAssembly.Module(readFileSync(path));
const imports = WebAssembly.Module.imports(module).filter((entry) => entry.kind === "function");
for (const name of ["fd_prestat_get", "fd_fdstat_get"]) {
  const index = imports.findIndex((entry) => entry.module === "wasi_snapshot_preview1" && entry.name === name);
  if (index >= 0) console.log(\`  call \${index}\`);
}
`,
  )
  chmodSync(objdump, 0o755)
  return sdk
}

function resolveTestSdk(context: TestContext): string {
  const current = process.env.WASI_SDK_PATH
  if (current && existsSync(resolve(current, "bin/llvm-objdump"))) return current
  return createDisassemblerStub(context)
}

test("the build host propagates a failed guest exit to make", (context) => {
  const { directory, put } = fixture(context)
  const program = resolve(directory, `.${BUILT}`)
  put(`.${BUILT}`, profileFixture())
  put("Lib/os.py", "")
  chmodSync(program, 0o755)
  const result = spawnSync(
    resolveNodeRunner().executable,
    [resolve(import.meta.dirname, "python-host.ts"), directory, BUILT, "./python.wasm"],
    { cwd: dirname(program), encoding: "utf8", timeout: 90_000 },
  )
  if (result.error) throw result.error
  assert.equal(result.status, 7, result.stderr)
})

test("staging rejects a Python interpreter without the load average import", async (context) => {
  const { directory, output, put } = fixture(context)
  const interpreter = profileFixture("runtime_fs.sysinfo")
  put("artifact/python-build.json", JSON.stringify(producerFixture(output, interpreter)))
  await assert.rejects(
    stagePythonArtifact(output, resolve(directory, "staged"), resolveTestSdk(context)),
    /missing required import runtime_fs\.sysinfo/,
  )
})

test("a validated artifact stages raw objects without generated TS and rejects legacy or altered interpreters", async (context) => {
  const { directory, output, put } = fixture(context)
  const sdk = resolveTestSdk(context)
  const interpreter = profileFixture()
  const receipt = producerFixture(output, interpreter)
  const { assets } = receipt
  put("artifact/python-build.json", JSON.stringify(receipt))
  const staged = resolve(directory, "staged")
  await stagePythonArtifact(output, staged, sdk)

  const published = stagedProgramFiles("python", { emitReferences: false }, 0)
  const stagedFiles = regularFiles(staged)
  const expectedFiles = Array.from(
    new Set(
      published.concat(["python-build.json", "python-stdlib.tgz", "THIRD_PARTY_NOTICES.txt"]),
    ),
  )
  expectedFiles.sort()
  assert.deepEqual(stagedFiles, expectedFiles)
  assert.ok(!existsSync(resolve(staged, "python-prepared.ts")))
  assert.ok(!existsSync(resolve(staged, "python-stdlib.ts")))

  const finalBytes = readFileSync(resolve(staged, "python.wasm"))
  assert.ok(WebAssembly.validate(finalBytes))
  assert.ok(gunzipSync(readFileSync(resolve(staged, "python.wasm.gz"))).equals(finalBytes))
  assert.ok(
    brotliDecompressSync(readFileSync(resolve(staged, "python.wasm.br"))).equals(finalBytes),
  )
  assert.equal(
    WebAssembly.Module.customSections(new WebAssembly.Module(finalBytes), "name").length,
    0,
  )
  assert.deepEqual(readFileSync(resolve(output, "python.wasm")), interpreter)
  validatePreparedProgram(
    JSON.parse(readFileSync(resolve(staged, "python-program.json"), "utf8")),
    finalBytes,
    readFileSync(resolve(output, "python-build.json")),
  )
  assert.deepEqual(
    readFileSync(resolve(staged, "python-build.json")),
    readFileSync(resolve(output, "python-build.json")),
  )
  assert.deepEqual(
    readFileSync(resolve(staged, "python-stdlib.tgz")),
    readFileSync(resolve(output, "python-stdlib.tgz")),
  )

  const preNetwork = profileFixture("runtime_net.")
  put("artifact/python.wasm", preNetwork)
  put(
    "artifact/python-build.json",
    JSON.stringify({
      ...receipt,
      interpreterBytes: preNetwork.length,
      assets: { ...assets, "python.wasm": sha256(preNetwork) },
    }),
  )
  await assert.rejects(
    stagePythonArtifact(output, resolve(directory, "pre-network"), sdk),
    /missing required import runtime_net\.socket/,
  )
  put("artifact/python.wasm", interpreter)
  put(
    "artifact/python-build.json",
    JSON.stringify({
      ...receipt,
      sourcePatch: { path: "patches/cpython-wasi-cwd.patch", sha256: "0".repeat(64) },
    }),
  )
  await assert.rejects(
    stagePythonArtifact(output, resolve(directory, "stale-startup"), sdk),
    /Legacy CPython PWD startup patch/,
  )
  put("artifact/python-build.json", JSON.stringify(producerFixture(output, cappedWasiFixture)))
  await assert.rejects(
    stagePythonArtifact(output, resolve(directory, "missing-shared-cwd"), sdk),
    /missing required import runtime_proc\.process_id/,
  )
  put("artifact/python.wasm", Uint8Array.from(interpreter).slice(0, -1))
  await assert.rejects(stagePythonArtifact(output, resolve(directory, "altered"), sdk))
})

test("the record of the source names the archive that the build unpacks", () => {
  const path = resolve(import.meta.dirname, "../third-party/cpython/provenance.json")
  const record = JSON.parse(readFileSync(path, "utf8"))
  assert.deepEqual(
    { url: record.archive_url, sha256: record.archive_sha256, bytes: record.archive_size },
    {
      url: pythonSource.archiveUrl,
      sha256: pythonSource.archiveSha256,
      bytes: pythonSource.archiveBytes,
    },
  )
})

test("source correspondence checks reject a changed pinned input", (context) => {
  const { directory, put } = fixture(context)
  put("source/Include/patchlevel.h", '#define PY_VERSION "3.15.2"\n')
  put("source/Platforms/WASI/config.toml", 'host-triple = "wasm32-wasip1"\n')
  put(
    "third-party/cpython/provenance.json",
    JSON.stringify({
      appliedPatches: sourcePatches(PATCH_LIST.INTERPRETER),
      sourceCorrespondence: {
        "Platforms/WASI/config.toml": sha256('host-triple = "wasm32-wasip1"\n'),
      },
    }),
  )
  verifyPythonSource(directory, resolve(directory, "source"))
  put("source/Platforms/WASI/config.toml", "changed upstream source")
  assert.throws(
    () => verifyPythonSource(directory, resolve(directory, "source")),
    /Platforms\/WASI\/config\.toml/,
  )
})

test("owned compiler scratch is removed after failure while caller data survives", async (context) => {
  const { directory, put } = fixture(context)
  put("scratch/caller.txt", "preserve")
  let created = ""
  await assert.rejects(
    withPythonWorkspace(resolve(directory, "scratch"), async (work) => {
      created = work
      writeFileSync(resolve(work, "compiler-output"), "disposable")
      throw new Error("build failure")
    }),
    /build failure/,
  )
  assert.equal(readFileSync(resolve(directory, "scratch/caller.txt"), "utf8"), "preserve")
  assert.throws(() => readFileSync(resolve(created, "compiler-output")), /ENOENT/)
})

test("full serialized producer receipts are byte-identical across different SDK and scratch roots", (context) => {
  const { directory, put } = fixture(context)
  const makeToolchain = (prefix: string) => {
    put(`${prefix}/sdk/VERSION`, "wasi-sdk-34.0\n")
    put(`${prefix}/sysroot/lib/wasm32-wasip1/libc.a`, "fake-libc-bytes")
    put(`${prefix}/sysroot/lib/waffle-process.o`, "fake-process-object")
    put(`${prefix}/sysroot/lib/waffle-sockets.o`, "fake-sockets-object")
    put(`${prefix}/sysroot/lib/waffle-locks.o`, "fake-locks-object")
    return {
      sdk: resolve(directory, `${prefix}/sdk`),
      sysroot: resolve(directory, `${prefix}/sysroot`),
      processObject: resolve(directory, `${prefix}/sysroot/lib/waffle-process.o`),
      socketsObject: resolve(directory, `${prefix}/sysroot/lib/waffle-sockets.o`),
      locksObject: resolve(directory, `${prefix}/sysroot/lib/waffle-locks.o`),
      libraries: fakeLibraries(resolve(directory, prefix)),
      cFlags: ["-mllvm"],
      cLinkFlags: [],
    }
  }
  const toolchainA = makeToolchain("root-alpha")
  const toolchainB = makeToolchain("nested/root-beta")
  const nodeRunner = resolveNodeRunner()
  assert.ok(!nodeRunner.executable.toLowerCase().endsWith("/bun"))
  assert.ok(pythonHostRunnerTemplate().startsWith(`${nodeRunner.executable} `))
  const runtimeIdentity = {
    name: "@waffle-os/runtime" as const,
    version: "0.0.181",
    commit: "511049b7c8624087272191bb306b21a396f16d4f",
    sha256: "a".repeat(64),
    waffleHostInterface: 8,
    commandRunnerSha256: "b".repeat(64),
  }
  const shared = {
    nodeRunner,
    buildDriverPython: "Python 3.14.10",
    runtimeIdentity,
    releaseDescriptor: {
      revision: pythonSource.revision,
      compressedSha256: "c".repeat(64),
      compressedBytes: 123,
      tarBytes: 456,
      payloadCount: 2,
      payloadBytes: 78,
    },
    descriptor: {
      cpython: pythonSource.revision,
      sha256: "c".repeat(64),
      compressedBytes: 123,
      tarBytes: 456,
      payloadFiles: 2,
      payloadBytes: 78,
    },
    assets: {
      "python.wasm": "d".repeat(64),
      "python-stdlib.tgz": "c".repeat(64),
      "python.NOTICES.txt": "e".repeat(64),
      "python-licenses.json": "f".repeat(64),
    },
    interpreterBytes: 1000,
    interpreterGzipBytes: 500,
    audit: {
      waffle: runtimeIdentity,
      imports: [],
      exports: [],
      nameSectionBytes: [],
      preopens: { "/": "/" },
      qualification: [],
    },
    qualification: [],
    nativeOracle: null,
  }
  const receiptA = JSON.stringify(
    buildPythonProducerReceiptObject({ ...shared, config: toolchainA }),
    null,
    2,
  )
  const receiptB = JSON.stringify(
    buildPythonProducerReceiptObject({ ...shared, config: toolchainB }),
    null,
    2,
  )
  assert.equal(receiptA, receiptB)
  assert.ok(!receiptA.includes("root-alpha"))
  assert.ok(!receiptB.includes("root-beta"))
  const idA = portableToolchainIdentity(toolchainA, [])
  const idB = portableToolchainIdentity(toolchainB, [])
  assert.equal(idA, idB)
})

test("ensurePreparedPythonSource validates offline archive and detects unlisted warm-tree edits", async (context) => {
  const { directory, put } = fixture(context)
  const pkgRoot = resolve(directory, "pkg")
  const sourceDir = resolve(pkgRoot, ".sources/cpython")
  const archiveDir = resolve(directory, "archives")
  put("pkg/.sources/cpython/Include/patchlevel.h", '#define PY_VERSION "3.15.2"\n')
  put("pkg/.sources/cpython/Platforms/WASI/config.toml", 'host-triple = "wasm32-wasip1"\n')
  put("pkg/.sources/cpython/Lib/os.py", "# original os.py\n")
  put(
    "pkg/third-party/cpython/provenance.json",
    JSON.stringify({
      appliedPatches: sourcePatches(PATCH_LIST.INTERPRETER),
      sourceCorrespondence: {
        "Platforms/WASI/config.toml": sha256('host-triple = "wasm32-wasip1"\n'),
      },
    }),
  )
  const treeSha256 = computeSourceTreeDigest(sourceDir)
  put(
    `pkg/.sources/cpython/${SOURCE_RECEIPT_FILE}`,
    JSON.stringify({
      schema: SOURCE_TREE_SCHEMA,
      archiveSha256: pythonSource.archiveSha256,
      treeSha256,
    }),
  )
  mkdirSync(archiveDir, { recursive: true })
  const prevArchiveDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const prevFetch = globalThis.fetch
  globalThis.fetch = (() => {
    throw new Error("Unexpected network fetch during offline warm preparation")
  }) as unknown as typeof fetch
  try {
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = archiveDir
    await assert.rejects(
      ensurePreparedPythonSource(pkgRoot),
      /Missing pre-downloaded cpython archive/,
    )
    delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    assert.equal(await ensurePreparedPythonSource(pkgRoot), sourceDir)
    put("pkg/.sources/cpython/Lib/os.py", "# tampered unlisted file\n")
    await assert.rejects(
      ensurePreparedPythonSource(pkgRoot),
      /Prepared CPython source tree modified on disk/,
    )
  } finally {
    globalThis.fetch = prevFetch
    if (prevArchiveDir === undefined) delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    else process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = prevArchiveDir
  }
})
