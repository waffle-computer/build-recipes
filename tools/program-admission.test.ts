import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createDeterministicTarGz, type ProgramPreparation } from "@waffle-os/runtime/tooling";
import { stageThreadedFixture } from "./threads/threaded-fork-fixture.ts";
import { admitProgramArtifacts } from "./program-admission.ts";
import { wasiLibcNotices } from "./notices/library-notices.ts";
import { CLEAN_PROGRAM_TEXT, SHORT_BUILD_ROOTS } from "./offline/build-paths-fixture.ts";
import {
  PYTHON_PRODUCER_FILENAME,
  PYTHON_PRODUCER_SCHEMA,
  PYTHON_STDLIB_FILENAME,
  type PythonStdlibDescriptor,
} from "./payloads/python-descriptor.ts";
import { FAMILY, RELEASE_SCHEMA_VERSION, validateReleaseCatalog } from "./release-schema.ts";
import {
  readCacheFileSafe,
  readCommittedSdkLock,
  sha256Hex,
  writeCacheFileAtomic,
} from "./runtime-bootstrap.ts";
import {
  createPinnedProgramPreparation,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
  type ProgramPreparationById,
} from "./wafflify-cli.ts";

/** The tests run the Wasm optimizer, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk");

function encodeU32(value: number): number[] {
  const bytes: number[] = [];
  let current = value >>> 0;
  do {
    let byte = current & 0x7f;
    current >>>= 7;
    if (current !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (current !== 0);
  return bytes;
}

function encodeName(text: string): number[] {
  const raw = Array.from(Buffer.from(text, "utf8"));
  return encodeU32(raw.length).concat(raw);
}

function wasmSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(encodeU32(payload.length), payload);
}

function wasmBody(instructions: readonly number[]): number[] {
  const body = [0x00].concat(instructions, [0x0b]);
  return encodeU32(body.length).concat(body);
}

function minimalWasiClockGuest(): Uint8Array {
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...wasmSection(1, [0x02, 0x60, 0x03, 0x7f, 0x7e, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x00]),
    ...wasmSection(
      2,
      [0x01].concat(
        encodeName("wasi_snapshot_preview1"),
        encodeName("clock_time_get"),
        [0x00, 0x00],
      ),
    ),
    ...wasmSection(3, [0x01, 0x01]),
    ...wasmSection(5, [0x01, 0x01, 0x01].concat(encodeU32(4096))),
    ...wasmSection(
      7,
      [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x01]),
    ),
    ...wasmSection(
      10,
      [0x01].concat(wasmBody([0x41, 0x00, 0x42, 0x00, 0x41, 0x00, 0x10, 0x00, 0x1a])),
    ),
  ]);
}

function appendFunctionNameSection(
  wasmBytes: Uint8Array,
  funcIndex: number,
  funcName: string,
): Uint8Array {
  const entry = encodeU32(funcIndex).concat(encodeName(funcName));
  const subsectionBody = encodeU32(1).concat(entry);
  const subsection = [0x01].concat(encodeU32(subsectionBody.length), subsectionBody);
  const section = wasmSection(0, encodeName("name").concat(subsection));
  return Buffer.concat([Buffer.from(wasmBytes), Buffer.from(section)]);
}

function minimalWasiClockGuestWithNames(): Uint8Array {
  return appendFunctionNameSection(minimalWasiClockGuest(), 1, "_start");
}

async function resolvePinnedOptimizer(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  scratchDir: string,
): Promise<string> {
  const expectedSha = sdk.tooling.programOptimizer.linuxX64Sha256;
  const candidates = [
    process.env.WASM_OPT,
    "/work/cache/binaryen-version_133/binaryen-version_133/bin/wasm-opt",
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    if (sha256Hex(readFileSync(candidate)) === expectedSha) return candidate;
  }
  const archiveName = sdk.tooling.programOptimizer.archive;
  const archiveSha = sdk.tooling.programOptimizer.archiveSha256;
  const archiveDir = join(SDK_CACHE_DIR, "archives");
  const cachedPath = join(archiveDir, `${archiveSha}-${archiveName}`);
  let archiveBytes = readCacheFileSafe(cachedPath);
  if (!archiveBytes) {
    const url = `https://github.com/WebAssembly/binaryen/releases/download/version_133/${archiveName}`;
    const response = await sdk.tooling.releaseDownload(url, { expectedSha256: archiveSha });
    if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
    archiveBytes = new Uint8Array(await response.arrayBuffer());
    writeCacheFileAtomic(archiveDir, `${archiveSha}-${archiveName}`, archiveBytes);
  }
  const archiveFile = join(scratchDir, archiveName);
  writeFileSync(archiveFile, archiveBytes);
  execFileSync("tar", ["-xzf", archiveFile, "-C", scratchDir, "binaryen-version_133/bin/wasm-opt"]);
  return join(scratchDir, "binaryen-version_133", "bin", "wasm-opt");
}

function buildPythonProducerBytes(
  rawWasmBytes: Uint8Array,
  stdlibTarGz: Buffer,
  overrides: Partial<PythonStdlibDescriptor> = {},
): Buffer {
  const revision = "a".repeat(40);
  const tarSize = overrides.tarBytes ?? gunzipSync(stdlibTarGz).byteLength;
  const descriptor: PythonStdlibDescriptor = {
    revision,
    compressedBytes: stdlibTarGz.byteLength,
    compressedSha256: createHash("sha256").update(stdlibTarGz).digest("hex"),
    tarBytes: tarSize,
    payloadCount: overrides.payloadCount ?? 2,
    payloadBytes: overrides.payloadBytes ?? 14,
    ...overrides,
  };
  return Buffer.from(
    JSON.stringify({
      schema: PYTHON_PRODUCER_SCHEMA,
      revision,
      interpreterBytes: rawWasmBytes.byteLength,
      assets: {
        "python.wasm": createHash("sha256").update(rawWasmBytes).digest("hex"),
      },
      stdlib: descriptor,
    }),
  );
}

function assertPythonAdmissionCases(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  nativePrep: ProgramPreparationById,
  optimizerExecutable: string,
  scratch: string,
): void {
  const pyDir = join(scratch, "python");
  const pyAssets = join(pyDir, "assets");
  mkdirSync(pyAssets, { recursive: true });
  const rawPyPath = join(scratch, "python-raw.wasm");
  const rawPyBytes = minimalWasiClockGuest();
  writeFileSync(rawPyPath, rawPyBytes);

  const stdlibTarGz = sdk.tooling.createDeterministicTarGz([
    { path: "lib/python3.13/os.py", bytes: Buffer.from("print(1)\n"), mode: 0o644 },
    { path: "lib/python3.13/sys.py", bytes: Buffer.from("x = 2"), mode: 0o644 },
  ]);
  const validProducer = buildPythonProducerBytes(rawPyBytes, stdlibTarGz);
  const producerFile = join(pyAssets, PYTHON_PRODUCER_FILENAME);
  writeFileSync(join(pyAssets, PYTHON_STDLIB_FILENAME), stdlibTarGz);
  writeFileSync(producerFile, validProducer);
  writeFileSync(join(pyAssets, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices());
  sdk.tooling.stageProgram(
    rawPyPath,
    join(pyAssets, "python.wasm"),
    { profile: sdk.tooling.VerificationMode.None },
    producerFile,
    { optimizerExecutable, prepare: nativePrep("python"), emitReferences: false },
  );

  const pyFiles = [
    "assets/python.wasm",
    "assets/python-program.json",
    "assets/python-build.json",
    "assets/python-stdlib.tgz",
    "assets/THIRD_PARTY_NOTICES.txt",
  ];
  const admitted = admitProgramArtifacts(pyDir, {
    family: "python",
    files: pyFiles,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  });
  expect(
    admitted.payloads.map(({ name, filename, mountPath, path }) => [
      name,
      filename,
      mountPath,
      path,
    ]),
  ).toEqual([["stdlib", "python-stdlib.tgz", "/", "assets/python-stdlib.tgz"]]);
  const admittedStdlib = admitted.payloads[0]!;
  const { descriptor } = admittedStdlib;
  const stdlibPayload = {
    name: admittedStdlib.name,
    filename: admittedStdlib.filename,
    mountPath: admittedStdlib.mountPath,
    descriptor,
  };
  expect(descriptor.payloadCount).toBe(2);
  expect(descriptor.payloadBytes).toBe(14);
  expect(descriptor.compressedSha256).toBe(createHash("sha256").update(stdlibTarGz).digest("hex"));

  // Round-trip the admitted payload through release-schema.ts (verifies identical field names).
  expect(() =>
    validateReleaseCatalog({
      schema: RELEASE_SCHEMA_VERSION,
      operation: "dry-run",
      tag: "programs-v0.0.32",
      version: "0.0.32",
      sourceCommit: "b".repeat(40),
      dirty: false,
      tagState: "clean-annotated",
      assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
      runtime: {
        name: "@waffle-os/runtime",
        version: "0.0.181",
        url: "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-0.0.181.tgz",
        bytes: 100,
        sha256: "c".repeat(64),
        waffleHostInterface: 8,
        commit: "d".repeat(40),
      },
      wafflify: {
        target: "x86_64-unknown-linux-musl",
        tag: "@waffle-os/relay@0.0.181",
        archive: {
          filename: "wafflify-x86_64-unknown-linux-musl.tar.gz",
          bytes: 100,
          sha256: "e".repeat(64),
          mediaType: "application/gzip",
        },
        revision: 5,
        interruptRevision: 43,
      },
      licenseGate: {
        passed: true,
        baseClosurePermissive: true,
        copyleftOptInFamilies: ["diffutils", "git-wasi"],
        families: [{ family: "python", category: "permissive", expression: "PSF-2.0" }],
      },
      baseFamilies: ["coreutils", "findutils", "grep", "ripgrep", "sed"],
      families: [
        {
          name: "python",
          sourceDirectory: "packages/python",
          sourceTree: "f".repeat(40),
          waffleHostInterface: 8,
          programs: [
            {
              id: "python",
              target: "wasm32-wasip1",
              path: "/usr/bin/python",
              aliases: ["/usr/bin/python3", "/bin/python3"],
              wasm: "python.wasm",
              gzip: "python.wasm.gz",
              brotli: "python.wasm.br",
              copies: [],
              derivation: "python-program.json",
              prepared: { ok: true },
            },
          ],
          artifacts: [
            {
              filename: "python.wasm",
              path: "assets/python.wasm",
              bytes: 10,
              sha256: "1".repeat(64),
              mediaType: "application/wasm",
            },
            {
              filename: "python.wasm.gz",
              path: "assets/python.wasm.gz",
              bytes: 10,
              sha256: "2".repeat(64),
              mediaType: "application/gzip",
            },
            {
              filename: "python.wasm.br",
              path: "assets/python.wasm.br",
              bytes: 10,
              sha256: "3".repeat(64),
              mediaType: "application/octet-stream",
            },
            {
              filename: "python-program.json",
              path: "assets/python-program.json",
              bytes: 10,
              sha256: "4".repeat(64),
              mediaType: "application/json",
            },
            {
              filename: "python-build.json",
              path: "assets/python-build.json",
              bytes: 10,
              sha256: "5".repeat(64),
              mediaType: "application/json",
            },
            {
              filename: "python-stdlib.tgz",
              path: "assets/python-stdlib.tgz",
              bytes: descriptor.compressedBytes,
              sha256: descriptor.compressedSha256,
              mediaType: "application/gzip",
            },
            {
              filename: "python-NOTICES.txt",
              path: "assets/python-NOTICES.txt",
              bytes: 10,
              sha256: "6".repeat(64),
              mediaType: "text/plain; charset=utf-8",
            },
          ],
          spdx: { ok: true },
          correspondingSource: {
            schema: "waffle-corresponding-source/1",
            filename: `python-source-${"9".repeat(64)}.tar.gz`,
            bytes: 100,
            sha256: "9".repeat(64),
            manifestSha256: "8".repeat(64),
            sourceCommit: "b".repeat(40),
            sourceTree: "f".repeat(40),
          },
          payloads: [stdlibPayload],
          requires: [],
        },
      ],
    }),
  ).not.toThrow();

  // Plain text with matching compressed digest must be rejected as invalid gzip/tar.
  const plainText = Buffer.from("definitely not a tar.gz archive");
  writeFileSync(join(pyAssets, PYTHON_STDLIB_FILENAME), plainText);
  writeFileSync(
    join(pyAssets, PYTHON_PRODUCER_FILENAME),
    buildPythonProducerBytes(rawPyBytes, plainText, { tarBytes: plainText.byteLength }),
  );
  expect(() => admitProgramArtifacts(pyDir, { family: "python", files: pyFiles })).toThrow();

  // Wrong payloadCount with valid tar.gz must be rejected.
  writeFileSync(join(pyAssets, PYTHON_STDLIB_FILENAME), stdlibTarGz);
  writeFileSync(
    join(pyAssets, PYTHON_PRODUCER_FILENAME),
    buildPythonProducerBytes(rawPyBytes, stdlibTarGz, { payloadCount: 99 }),
  );
  expect(() => admitProgramArtifacts(pyDir, { family: "python", files: pyFiles })).toThrow(
    /payloadCount disagrees/,
  );

  // A payload archive the family does not declare must be rejected.
  writeFileSync(join(pyAssets, PYTHON_PRODUCER_FILENAME), validProducer);
  writeFileSync(join(pyAssets, "python-extras.tgz"), stdlibTarGz);
  expect(() =>
    admitProgramArtifacts(pyDir, {
      family: "python",
      files: pyFiles.concat("assets/python-extras.tgz"),
    }),
  ).toThrow(/Payload archive is not declared for family "python"/);
  rmSync(join(pyAssets, "python-extras.tgz"));

  // Retired python-stdlib.json on disk must be rejected.
  writeFileSync(join(pyAssets, PYTHON_PRODUCER_FILENAME), validProducer);
  writeFileSync(join(pyAssets, "python-stdlib.json"), "{}\n");
  expect(() => admitProgramArtifacts(pyDir, { family: "python", files: pyFiles })).toThrow(
    /Retired Python payload/,
  );
}

const STOCK_CONFIG = Buffer.from(
  'shown_boxes = "cpu proc"\nproc_mem_bytes = True\nshow_disks = False\nshow_cpu_freq = False\n',
);
const BTOP_MEMBER = { path: ".config/btop/btop.conf", bytes: STOCK_CONFIG, mode: 0o644 };
const BTOP_ARCHIVE = "btop-home-defaults.tgz";

test("rejects missing, duplicate, non-stock and undeclared btop payloads before admitting programs", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-btop-home-"));
  try {
    const archive = join(root, BTOP_ARCHIVE);
    const config = join(root, "config/btop.conf");
    mkdirSync(join(root, "config"));
    writeFileSync(config, STOCK_CONFIG);
    const admit = (files = [BTOP_ARCHIVE]) =>
      admitProgramArtifacts(root, { family: FAMILY.BTOP, files });
    expect(() => admit([])).toThrow(/exactly one/);
    expect(() => admit([BTOP_ARCHIVE, "other/" + BTOP_ARCHIVE])).toThrow(/exactly one/);
    expect(() => admit([BTOP_ARCHIVE, "btop-extra.tgz"])).toThrow(/not declared/);
    const tar = gunzipSync(createDeterministicTarGz([BTOP_MEMBER]));
    const duplicate = gzipSync(Buffer.concat([tar.subarray(0, 1024), tar]));
    const budgeted = Buffer.from(STOCK_CONFIG.toString().replace("cpu proc", "cpu mem proc"));
    const altered = Buffer.from(STOCK_CONFIG.toString().replace("True", "true"));
    for (const invalid of [
      duplicate,
      createDeterministicTarGz([{ ...BTOP_MEMBER, path: ".config/btop/btop-budgeted.conf" }]),
      createDeterministicTarGz([BTOP_MEMBER, { ...BTOP_MEMBER, path: "extra" }]),
      createDeterministicTarGz([{ ...BTOP_MEMBER, bytes: altered }]),
      createDeterministicTarGz([{ ...BTOP_MEMBER, bytes: budgeted }]),
      createDeterministicTarGz([{ ...BTOP_MEMBER, mode: 0o755 }]),
    ]) {
      writeFileSync(archive, invalid);
      expect(() => admit()).toThrow(/stock|larger than|too large|output length/i);
    }
    writeFileSync(config, budgeted);
    writeFileSync(archive, createDeterministicTarGz([{ ...BTOP_MEMBER, bytes: budgeted }]));
    expect(() => admit()).toThrow(/Expected stock config/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function assertBtopAdmissionCases(
  sdk: Awaited<ReturnType<typeof verifyAndLoadInstalledSdk>>,
  prepare: ProgramPreparationById,
  optimizerExecutable: string,
  scratch: string,
): void {
  const recipeRoot = join(scratch, "btop");
  const dist = join(recipeRoot, "dist");
  mkdirSync(dist, { recursive: true });
  mkdirSync(join(recipeRoot, "config"));
  writeFileSync(join(recipeRoot, "config/btop.conf"), STOCK_CONFIG);
  const files = ["btop.wasm", "btop-program.json", BTOP_ARCHIVE];
  const archive = createDeterministicTarGz([BTOP_MEMBER]);
  writeFileSync(join(dist, BTOP_ARCHIVE), archive);
  const admit = () =>
    admitProgramArtifacts(dist, {
      family: FAMILY.BTOP,
      recipeRoot,
      files,
      requireCompanions: true,
    });
  const destination = join(dist, "btop.wasm");
  const btopPreparation = prepare(FAMILY.BTOP);
  const options = { optimizerExecutable, prepare: btopPreparation, emitReferences: false };
  sdk.tooling.stageProgram(join(scratch, "awk-raw.wasm"), destination, {}, undefined, options);
  expect(admit).toThrow(/supervised-thread/);

  const wasm = join(scratch, "thread.wasm");
  expect(() =>
    stageThreadedFixture(wasm, destination, btopPreparation, optimizerExecutable, 1024),
  ).toThrow(/guest memory cap changed/);
  stageThreadedFixture(wasm, destination, btopPreparation, optimizerExecutable);
  const admitted = admit();
  expect(admitted.payloads).toEqual([
    {
      name: "home-defaults",
      mountPath: "/etc/skel",
      path: BTOP_ARCHIVE,
      filename: BTOP_ARCHIVE,
      descriptor: {
        compressedBytes: archive.length,
        compressedSha256: sha256Hex(archive),
        tarBytes: 2048,
        payloadCount: 1,
        payloadBytes: 88,
      },
    },
  ]);
  const packaged = admitProgramArtifacts(recipeRoot, {
    family: FAMILY.BTOP,
    files: files.map((file) => "dist/" + file),
  });
  expect(packaged.payloads[0]?.descriptor).toEqual(admitted.payloads[0]!.descriptor);
}

function guestWithText(text: string): Uint8Array {
  const payload = [0x01, 0x00, 0x41, 0x00, 0x0b].concat(encodeName(text));
  return Buffer.concat([minimalWasiClockGuest(), Buffer.from(wasmSection(11, payload))]);
}

/**
 * Two functions that can be on the stack in a fork, so that a list can split them. They differ, because the optimizer
 * makes one of two that are the same.
 */
const TWO_FORKING_FUNCTIONS = `(module
  (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (import "runtime_proc" "fork_resume" (func $resume (result i32)))
  (global $sp (mut i32) (i32.const 65536))
  (memory (export "memory") 2 4096)
  (func (export "stack") (param i32) (result i32) (global.set $sp (local.get 0)) (global.get $sp))
  (func $rare (export "rare") (global.set $sp (call $suspend (call $reserve) (call $resume))))
  (func $_start (export "_start") (drop (call $suspend (call $reserve) (call $resume)))))`;

describe("raw-object program admission", () => {
  test("binds files of copies for fork to the bytes in their program's derivation", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT);
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR });
    const cli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR });
    const scratch = mkdtempSync(join(tmpdir(), "waffle-admit-copies-"));
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch);
      const preparation = await sdk.tooling.loadWafflifyPreparation();
      const packing = await sdk.tooling.loadProgramPacking();
      const raw = join(scratch, "dash-raw.wasm");
      const flags = ["-", "-g", "--enable-bulk-memory", "--emit-target-features", "-o", raw];
      execFileSync(optimizerExecutable, flags, { input: TWO_FORKING_FUNCTIONS });
      const directory = join(scratch, "dash");
      mkdirSync(directory);
      const destination = join(directory, "dash.wasm");
      const stage = (prepare: ProgramPreparation) =>
        sdk.tooling.stageProgram(raw, destination, { forkProfile: "continuation" }, undefined, {
          optimizerExecutable,
          prepare,
          emitReferences: false,
        });
      const program = ["dash.wasm", "dash-program.json"];
      const copies = ["dash.fork.wasm", "dash.fork-rest.wasm"];
      const admit = (files: readonly string[]) =>
        admitProgramArtifacts(directory, { family: FAMILY.DASH, files, requireCompanions: true });

      stage(preparation);
      expect(() => admit(program)).toThrow(/prepared but not packed/);

      const pinned = await createPinnedProgramPreparation(cli.executablePath, sdk.tooling, {
        expectedBinarySha256: cli.binarySha256,
      });
      expect(() => stage(pinned("dash", ["_start", "gone"]))).toThrow(
        /usual forks of dash names functions that it doesn't have: gone/,
      );

      stage(packing(preparation, { id: "dash", usualForks: ["_start"], insideBytes: 0 }));
      const admitted = admit(program.concat(copies));
      expect(admitted.programs.map(({ id }) => id)).toEqual(["dash"]);
      expect(admitted.programs[0]!.copies.map((file) => file.wasmPath)).toEqual(copies);
      expect(admitted.files).toContain("dash.fork-rest.wasm.br");
      expect(() => admit(program.concat("dash.fork.wasm"))).toThrow(
        /Missing declared file of copies: dash\.fork-rest\.wasm/,
      );

      const usual = readFileSync(join(directory, "dash.fork.wasm"));
      writeFileSync(
        join(directory, "dash.fork.wasm"),
        readFileSync(join(directory, "dash.fork-rest.wasm")),
      );
      expect(() => admit(program.concat(copies))).toThrow(/differs from the derivation/);
      writeFileSync(join(directory, "dash.fork.wasm"), usual);
      rmSync(join(directory, "dash.fork.wasm.gz"));
      expect(() => admit(program.concat(copies))).toThrow(
        /Missing required program companion: dash\.fork\.wasm\.gz/,
      );

      stage(packing(preparation, { id: "dash" }));
      expect(copies.filter((file) => existsSync(join(directory, file)))).toEqual([]);
      for (const file of copies) writeFileSync(join(directory, file), usual);
      expect(() => admit(program.concat(copies))).toThrow(/Orphan file of copies/);
    } finally {
      cli.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("refuses a path of the build machine, and admits guest paths that look like one", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT);
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR });
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR });
    const scratch = mkdtempSync(join(tmpdir(), "waffle-admit-paths-"));
    const originalHome = process.env.CARGO_HOME;
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch);
      const prepare = await createPinnedProgramPreparation(resolved.executablePath, sdk.tooling, {
        expectedBinarySha256: resolved.binarySha256,
      });
      const stage = (name: string, text: string) => {
        const directory = join(scratch, name);
        const raw = join(scratch, `${name}-raw.wasm`);
        mkdirSync(directory);
        writeFileSync(raw, guestWithText(text));
        const btopPreparation = prepare(FAMILY.BTOP);
        const options = { optimizerExecutable, prepare: btopPreparation, emitReferences: false };
        sdk.tooling.stageProgram(raw, join(directory, "awk.wasm"), {}, undefined, options);
        const files = ["awk.wasm", "awk-program.json"];
        return () => admitProgramArtifacts(directory, { family: "awk", files });
      };
      const refusal = /awk\.wasm contains a path of the build machine/;
      const source = resolve(import.meta.dirname, "awk-source.c");
      expect(stage("checkout", source)).toThrow(refusal);
      expect(stage("after-letter", `unwrap${source}`)).toThrow(refusal);
      // The segment's length byte in front of this path is 64, which is "@".
      const home = "/builder/cargo";
      const path = `${home}/registry/src/`.padEnd(64, "x");
      process.env.CARGO_HOME = home;
      expect(stage("length-64", path)).toThrow(refusal);
      const admitClean = stage("clean", CLEAN_PROGRAM_TEXT);
      for (const [index, home] of SHORT_BUILD_ROOTS.entries()) {
        process.env.CARGO_HOME = home;
        expect(admitClean().programs.length).toBe(1);
        const leak = `${CLEAN_PROGRAM_TEXT}\0${join(home, "registry/src/clap/src/lib.rs")}`;
        expect(stage(`leak-${index}`, leak)).toThrow(refusal);
      }
    } finally {
      if (originalHome === undefined) delete process.env.CARGO_HOME;
      else process.env.CARGO_HOME = originalHome;
      resolved.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("admits valid staged artifacts and enforces canonical paths, required symbols, clean directories, and Python tar verification", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT);
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR });
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR });
    const scratch = mkdtempSync(join(tmpdir(), "waffle-admit-test-"));
    try {
      const optimizerExecutable = await resolvePinnedOptimizer(sdk, scratch);
      const nativePrep = await createPinnedProgramPreparation(
        resolved.executablePath,
        sdk.tooling,
        {
          expectedBinarySha256: resolved.binarySha256,
        },
      );

      const pkgDir = join(scratch, "pkg");
      const distDir = join(pkgDir, "dist");
      mkdirSync(distDir, { recursive: true });
      const rawPath = join(scratch, "awk-raw.wasm");
      const stagedPath = join(distDir, "awk.wasm");
      writeFileSync(rawPath, minimalWasiClockGuestWithNames());
      sdk.tooling.stageProgram(
        rawPath,
        stagedPath,
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        {
          optimizerExecutable,
          prepare: nativePrep("awk"),
          emitReferences: false,
          emitSymbols: true,
        },
      );
      writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices(), "utf8");
      writeFileSync(
        join(pkgDir, "package-artifacts.json"),
        JSON.stringify({
          files: [
            "dist/awk.wasm",
            "dist/awk-program.json",
            "dist/awk-symbols.json",
            "dist/THIRD_PARTY_NOTICES.txt",
          ],
        }),
      );

      const admitted = admitProgramArtifacts(pkgDir, {
        family: "awk",
        requireCompanions: true,
        requireWasiLibcNotice: true,
      });
      expect(admitted.programs.length).toBe(1);
      expect(admitted.programs[0]!.symbolsPath).toBe("dist/awk-symbols.json");
      expect(admitted.programs[0]!.companions.length).toBe(2);
      expect(admitted.wasiLibcNotices).toEqual(["dist/THIRD_PARTY_NOTICES.txt"]);

      const gitDir = join(scratch, "ordinary-git");
      mkdirSync(gitDir);
      sdk.tooling.stageProgram(rawPath, join(gitDir, "git.wasm"), {}, undefined, {
        optimizerExecutable,
        prepare: nativePrep("git", []),
        emitReferences: false,
      });
      expect(() =>
        admitProgramArtifacts(gitDir, {
          family: "git-wasi",
          files: ["git.wasm", "git-program.json"],
          requireCompanions: true,
        }),
      ).toThrow(/supervised-thread/);
      // Rejects package.json, ./package.json, TypeScript scripts, and zero-program inventories.
      writeFileSync(join(pkgDir, "package.json"), '{"name":"bad"}\n');
      writeFileSync(join(distDir, "wrapper.ts"), "export const x = 1\n");
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", files: ["package.json"] }),
      ).toThrow(/Disallowed artifact role/);
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", files: ["./package.json"] }),
      ).toThrow(/Non-canonical logical artifact path/);
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", files: ["dist/wrapper.ts"] }),
      ).toThrow(/Disallowed artifact role/);
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: ["dist/THIRD_PARTY_NOTICES.txt"],
        }),
      ).toThrow(/declares zero programs/);

      // Rejects undeclared wrapper and generated -prepared.ts present on disk in dist/.
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", requireCompanions: true }),
      ).toThrow(/Undeclared files in staged output directory/);
      rmSync(join(distDir, "wrapper.ts"));
      writeFileSync(join(distDir, "awk-prepared.ts"), "export default {}\n");
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", requireCompanions: true }),
      ).toThrow(/Generated TypeScript reference present on disk/);
      rmSync(join(distDir, "awk-prepared.ts"));

      // Rejects orphan companions and orphan derivations declared under an otherwise valid family.
      writeFileSync(join(distDir, "other.wasm.gz"), gzipSync(Buffer.from("orphan")));
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: [
            "dist/awk.wasm",
            "dist/awk-program.json",
            "dist/awk-symbols.json",
            "dist/THIRD_PARTY_NOTICES.txt",
            "dist/other.wasm.gz",
          ],
          requireCompanions: true,
        }),
      ).toThrow(/Orphan program companion/);
      rmSync(join(distDir, "other.wasm.gz"));
      writeFileSync(join(distDir, "other-program.json"), '{"orphan":true}\n');
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: [
            "dist/awk.wasm",
            "dist/awk-program.json",
            "dist/awk-symbols.json",
            "dist/THIRD_PARTY_NOTICES.txt",
            "dist/other-program.json",
          ],
          requireCompanions: true,
        }),
      ).toThrow(/Orphan program derivation/);
      rmSync(join(distDir, "other-program.json"));

      // Accepts deeper declared nested auxiliary directories and rejects undeclared sidecars at intermediate levels.
      const evidenceDir = join(pkgDir, "evidence");
      const nestedLicenseDir = join(evidenceDir, "licenses", "mit");
      mkdirSync(nestedLicenseDir, { recursive: true });
      writeFileSync(join(evidenceDir, "awk-evidence.json"), '{"ok":true}\n');
      writeFileSync(join(nestedLicenseDir, "LICENSE"), "MIT\n");
      const nestedInventory = [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk-symbols.json",
        "dist/THIRD_PARTY_NOTICES.txt",
        "evidence/awk-evidence.json",
        "evidence/licenses/mit/LICENSE",
      ];
      expect(
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: nestedInventory,
          requireCompanions: true,
        }).programs[0]?.id,
      ).toBe("awk");
      writeFileSync(join(evidenceDir, "licenses", "other-program.json"), '{"undeclared":true}\n');
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: nestedInventory,
          requireCompanions: true,
        }),
      ).toThrow(
        /Undeclared files in staged output directory: evidence\/licenses\/other-program\.json/,
      );
      rmSync(evidenceDir, { recursive: true, force: true });

      // Mixed-root layout: root auxiliary output passes alongside package metadata, then fails once a stray root sidecar appears.
      const rootEvidence = join(pkgDir, "awk-evidence.json");
      const strayRootSidecar = join(pkgDir, "other-program.json");
      writeFileSync(rootEvidence, '{"ok":true}\n');
      const mixedRootInventory = [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk-symbols.json",
        "dist/THIRD_PARTY_NOTICES.txt",
        "awk-evidence.json",
      ];
      expect(
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: mixedRootInventory,
          requireCompanions: true,
        }).programs[0]?.id,
      ).toBe("awk");
      writeFileSync(strayRootSidecar, '{"undeclared":true}\n');
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: mixedRootInventory,
          requireCompanions: true,
        }),
      ).toThrow(/Undeclared files in staged output directory: other-program\.json/);
      rmSync(rootEvidence);
      rmSync(strayRootSidecar);

      // Scans flat root-level staged layouts and rejects undeclared files alongside root guests.
      const flatDir = join(scratch, "flat-awk");
      mkdirSync(flatDir, { recursive: true });
      sdk.tooling.stageProgram(
        rawPath,
        join(flatDir, "awk.wasm"),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep("awk"), emitReferences: false },
      );
      writeFileSync(join(flatDir, "stray-extra.txt"), "unlisted\n");
      expect(() =>
        admitProgramArtifacts(flatDir, {
          family: "awk",
          files: ["awk.wasm", "awk-program.json"],
          requireCompanions: true,
        }),
      ).toThrow(/Undeclared files in staged output directory: stray-extra\.txt/);
      rmSync(join(flatDir, "stray-extra.txt"));
      expect(
        admitProgramArtifacts(flatDir, {
          family: "awk",
          files: ["awk.wasm", "awk-program.json"],
          requireCompanions: true,
        }).programs[0]?.id,
      ).toBe("awk");

      // Enforces REQUIRED_SYMBOL_PROGRAM_IDS ("echo") even when derivation omits symbols.
      const echoDir = join(scratch, "echo-pkg");
      mkdirSync(join(echoDir, "dist"), { recursive: true });
      sdk.tooling.stageProgram(
        rawPath,
        join(echoDir, "dist", "echo.wasm"),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        {
          optimizerExecutable,
          prepare: nativePrep("echo"),
          emitReferences: false,
          emitSymbols: false,
        },
      );
      writeFileSync(join(echoDir, "dist", "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices(), "utf8");
      expect(() =>
        admitProgramArtifacts(echoDir, {
          family: "coreutils",
          files: ["dist/echo.wasm", "dist/echo-program.json", "dist/THIRD_PARTY_NOTICES.txt"],
          requireCompanions: true,
          requireWasiLibcNotice: true,
        }),
      ).toThrow(/Required symbol sidecar missing from derivation for "echo"/);

      // Rejects unbound symbol sidecar on disk beside guest.
      writeFileSync(join(distDir, "rogue-symbols.json"), '{"names":[]}\n');
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", requireCompanions: true }),
      ).toThrow(/Program symbols are not declared/);
      rmSync(join(distDir, "rogue-symbols.json"));

      // Rejects missing wasi-libc notice when required.
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: ["dist/awk.wasm", "dist/awk-program.json", "dist/awk-symbols.json"],
          requireWasiLibcNotice: true,
        }),
      ).toThrow(/Undeclared files|lacks the wasi-libc notice/);

      // Rejects tampered .gz companion and oversized companion bomb.
      const gzBackup = readFileSync(`${stagedPath}.gz`);
      writeFileSync(`${stagedPath}.gz`, gzipSync(Buffer.from("wrong-bytes")));
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", requireCompanions: true }),
      ).toThrow(/Program companion differs/);
      writeFileSync(`${stagedPath}.gz`, gzipSync(Buffer.alloc(1024 * 1024, 0x41)));
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", requireCompanions: true }),
      ).toThrow();
      writeFileSync(`${stagedPath}.gz`, gzBackup);

      // Rejects retained Wasm name section.
      const wasmBackup = readFileSync(stagedPath);
      writeFileSync(stagedPath, appendFunctionNameSection(wasmBackup, 1, "_start"));
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", requireCompanions: false }),
      ).toThrow(/still contains a name section/);
      writeFileSync(stagedPath, wasmBackup);

      // Rejects nonlocal path escape and symlinked asset.
      expect(() =>
        admitProgramArtifacts(pkgDir, { family: "awk", files: ["../awk-raw.wasm"] }),
      ).toThrow(/Non-canonical logical path segment/);
      const linked = join(distDir, "awk-license-bad.txt");
      symlinkSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), linked);
      expect(() =>
        admitProgramArtifacts(pkgDir, {
          family: "awk",
          files: [
            "dist/awk.wasm",
            "dist/awk-program.json",
            "dist/awk-symbols.json",
            "dist/THIRD_PARTY_NOTICES.txt",
            "dist/awk-license-bad.txt",
          ],
        }),
      ).toThrow(/symlinked path/);
      rmSync(linked);

      // Rejects cyclic package dependencies while enforcing canonical family IDs recursively.
      const depsRoot = join(scratch, "deps");
      const depAwk = join(depsRoot, "awk");
      const depGrep = join(depsRoot, "grep");
      mkdirSync(join(depAwk, "dist"), { recursive: true });
      mkdirSync(join(depGrep, "dist"), { recursive: true });
      sdk.tooling.stageProgram(
        rawPath,
        join(depAwk, "dist", "awk.wasm"),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep("awk"), emitReferences: false },
      );
      sdk.tooling.stageProgram(
        rawPath,
        join(depGrep, "dist", "grep.wasm"),
        { profile: sdk.tooling.VerificationMode.None },
        undefined,
        { optimizerExecutable, prepare: nativePrep("grep"), emitReferences: false },
      );
      writeFileSync(
        join(depAwk, "package-artifacts.json"),
        JSON.stringify({
          files: ["dist/awk.wasm", "dist/awk-program.json"],
          dependencies: ["grep"],
        }),
      );
      writeFileSync(
        join(depGrep, "package-artifacts.json"),
        JSON.stringify({
          files: ["dist/grep.wasm", "dist/grep-program.json"],
          dependencies: ["awk"],
        }),
      );
      expect(() => admitProgramArtifacts(depAwk, { family: "awk" })).toThrow(
        /Cyclic family admission dependency/,
      );

      assertBtopAdmissionCases(sdk, nativePrep, optimizerExecutable, scratch);

      // Python tar verification + release-schema round trip.
      assertPythonAdmissionCases(sdk, nativePrep, optimizerExecutable, scratch);
    } finally {
      resolved.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});
