import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { waffle } from "@waffle-os/runtime/vite"
import { build as viteBuild } from "vite"
import {
  chromiumWebGpuLaunchOptions,
  verifyWebGpuAdapter,
  WEBGPU_ADAPTER_MODE,
} from "../packages/webgpu-sdk/tests/chromium-webgpu-adapter.ts"
import {
  CONSUMER_TRANSPORT,
  ENCODED_SHA256_MISMATCH_PREFIX,
  evaluateCorruptProbeResult,
  fetchVerifiedPayloadFiles,
  fetchVerifiedProgramBytes,
  gunzipBounded,
  HTTP_ERROR_PREFIX,
  hydrateCatalogPayloadsForFamily,
  INTEGRITY_ERROR_PREFIX,
  readResponseBytesBounded,
  resolveCatalogPayloads,
  runCorruptPayloadProbe,
  verifyAndParseCatalogBytes,
  verifyPayloadArchiveBytes,
  verifyProgramPayloadBytes,
  type ConsumerTransport,
  type ResolvedCatalogPayload,
} from "./program-registry-consumer-client.ts"
import { navigateTestPage } from "../tools/browser/navigate-test-page.ts"
import {
  BROWSER_ENGINE,
  CATALOG_MAX_BYTES,
  type BrowserEngine,
  type ProgramReleaseCatalog,
  type ReleaseFamily,
  type ReleaseProgram,
} from "../tools/release-schema.ts"
import {
  assertProbeExpectation,
  KNOWN_REFUSAL_MARKERS,
  NO_EXIT_KIND,
  ORDINARY_EXIT_KIND,
  PROBE_OUTCOME,
  RUN_THREW_EXIT_KIND,
  type ConsumerCommandSpec,
  type ProbeExpectation,
  type RefusalReason,
} from "./qualification-policy.ts"

export {
  CONSUMER_TRANSPORT,
  ENCODED_SHA256_MISMATCH_PREFIX,
  evaluateCorruptProbeResult,
  fetchVerifiedPayloadFiles,
  fetchVerifiedProgramBytes,
  gunzipBounded,
  HTTP_ERROR_PREFIX,
  hydrateCatalogPayloadsForFamily,
  INTEGRITY_ERROR_PREFIX,
  readResponseBytesBounded,
  resolveCatalogPayloads,
  runCorruptPayloadProbe,
  verifyAndParseCatalogBytes,
  verifyPayloadArchiveBytes,
  verifyProgramPayloadBytes,
  type ConsumerTransport,
  type ResolvedCatalogPayload,
}

export interface ConsumerQualificationRun {
  readonly catalogUrl: string
  readonly catalogSha256: string
  readonly transport?: ConsumerTransport
  readonly command: ConsumerCommandSpec
  readonly expectation: ProbeExpectation
  readonly failureUrl: string
  readonly httpErrorUrl: string
}

export interface ConsumerQualificationOptions extends ConsumerQualificationRun {
  readonly engine: BrowserEngine
  readonly scratchRoot?: string
}

export interface ConsumerQualificationBatchOptions {
  readonly engine: BrowserEngine
  readonly runs: readonly ConsumerQualificationRun[]
  readonly scratchRoot?: string
}

export interface ConsumerPageOutcome {
  readonly isolated: boolean
  readonly support: {
    readonly worker: boolean
    readonly sharedArrayBuffer: boolean
  }
  readonly catalogStatus: number
  readonly catalogSha256: string
  readonly transport: ConsumerTransport
  readonly upfrontFetches: readonly string[]
  readonly fetchedUrls: readonly string[]
  readonly command: {
    /** The runtime's exit kind, or a sentinel when `runtime.run()` threw or reported no exit. */
    readonly exitKind: string
    /** Exit code of an ordinary exit; -1 otherwise. */
    readonly status: number
    readonly stdout: string
    readonly stderr: string
    readonly stopRequested: string | null
    readonly startFailure: string
  }
  readonly failureRejected: boolean
  readonly failureMessage: string
  readonly httpErrorRejectedAsIntegrity: boolean
  readonly httpErrorMessage: string
  readonly disposed: boolean
}

export interface ConsumerQualificationResult extends ConsumerPageOutcome {
  readonly engine: BrowserEngine
  readonly version: string
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
}

const CONSUMER_CLIENT_MODULE = resolve(import.meta.dirname, "program-registry-consumer-client.ts")
const WAYLAND_COMPOSITOR_MODULE = resolve(
  import.meta.dirname,
  "../packages/wink/tests/wayland-compositor.ts",
)
const WAYLAND_SOCKET_NAME = "wayland-0"
const WAYLAND_RUNTIME_DIR = "/run"
const DISPLAY_CANVAS_SIZE = 256
const NAVIGATION_TIMEOUT_MS = 30_000

function consumerEntrySource(): string {
  const clientImport = JSON.stringify(CONSUMER_CLIENT_MODULE)
  const compositorImport = JSON.stringify(WAYLAND_COMPOSITOR_MODULE)
  return `import { createRuntime, probeRuntimeSupport } from "@waffle-os/runtime";
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs";
import fsWorkerUrl from "@waffle-os/runtime/workers/fs?worker&url";
import preview1WorkerUrl from "@waffle-os/runtime/workers/preview1?worker&url";
import notificationWorkerUrl from "@waffle-os/runtime/workers/notification?worker&url";
import processOwnerWorkerUrl from "@waffle-os/runtime/workers/process-owner?worker&url";
import displayWorkerUrl from "@waffle-os/runtime/workers/display?worker&url";
import { startWinkWaylandCompositor } from ${compositorImport};
import {
  CONSUMER_TRANSPORT,
  ENCODED_SHA256_MISMATCH_PREFIX,
  HTTP_ERROR_PREFIX,
  fetchVerifiedProgramBytes,
  hydrateCatalogPayloadsForFamily,
  readResponseBytesBounded,
  runCorruptPayloadProbe,
  sha256HexWeb,
  verifyAndParseCatalogBytes,
} from ${clientImport};

const CATALOG_MAX_BYTES = ${CATALOG_MAX_BYTES};
const ORDINARY_EXIT_KIND = ${JSON.stringify(ORDINARY_EXIT_KIND)};
const RUN_THREW_EXIT_KIND = ${JSON.stringify(RUN_THREW_EXIT_KIND)};
const NO_EXIT_KIND = ${JSON.stringify(NO_EXIT_KIND)};
const WAYLAND_SOCKET_NAME = ${JSON.stringify(WAYLAND_SOCKET_NAME)};
const WAYLAND_RUNTIME_DIR = ${JSON.stringify(WAYLAND_RUNTIME_DIR)};
const DISPLAY_CANVAS_SIZE = ${DISPLAY_CANVAS_SIZE};
const CORRUPT_PROBE_PATH = "/usr/bin/waffle-corrupt-check";
const HTTP_ERROR_PROBE_PATH = "/usr/bin/waffle-http-error-check";
const decoder = new TextDecoder();

async function withWaylandDisplay(runtime, runFn) {
  await runtime.filesystem.mkdirp(WAYLAND_RUNTIME_DIR);
  const canvas = document.createElement("canvas");
  canvas.width = DISPLAY_CANVAS_SIZE;
  canvas.height = DISPLAY_CANVAS_SIZE;
  document.body.appendChild(canvas);
  const display = await runtime.display();
  const net = await runtime.network();
  let surface;
  let compositor;
  try {
    surface = display.createSurface(canvas);
    let resolveClient;
    const clientPromise = new Promise((resolve) => {
      resolveClient = resolve;
    });
    const session = display.createGraphicsSession((client) => resolveClient(client));
    const runDir = await runtime.filesystem.directoryHandle(WAYLAND_RUNTIME_DIR);
    let listener;
    try {
      listener = await net.listenLocal({
        directory: runDir.handle,
        name: WAYLAND_SOCKET_NAME,
        credentials: { pid: 0, uid: 1000, gid: 1000 },
      });
    } finally {
      runDir.release();
    }
    compositor = startWinkWaylandCompositor(listener, surface, () => clientPromise);
    return await runFn({
      graphics: session,
      displayEnv: {
        XDG_RUNTIME_DIR: WAYLAND_RUNTIME_DIR,
        WAYLAND_DISPLAY: WAYLAND_SOCKET_NAME,
      },
    });
  } finally {
    try {
      if (compositor) await compositor.close();
    } finally {
      if (surface) surface.dispose();
      canvas.remove();
    }
  }
}

async function qualify() {
  const params = new URL(location.href).searchParams;
  const catalogUrl = params.get("catalog");
  const expectedCatalogSha = params.get("sha256");
  const transport = params.get("transport") || CONSUMER_TRANSPORT.RAW;
  const familyName = params.get("family");
  const programId = params.get("programId");
  const commandPath = params.get("path");
  const argv = JSON.parse(params.get("argv") || "[]");
  const extraEnv = JSON.parse(params.get("env") || "{}");
  const graphicsDisplay = params.get("graphicsDisplay") === "1";
  const failureUrl = params.get("failureUrl");
  const httpErrorUrl = params.get("httpErrorUrl");
  if (!failureUrl) throw new Error("failureUrl is required for corrupt-payload integrity qualification");
  if (!httpErrorUrl) throw new Error("httpErrorUrl is required for HTTP error rejection qualification");

  const support = await probeRuntimeSupport();
  const response = await fetch(catalogUrl, { mode: "cors", credentials: "omit" });
  if (response.status !== 200) {
    throw new Error(HTTP_ERROR_PREFIX + " Catalog fetch failed: HTTP " + response.status);
  }
  const catalogBytes = await readResponseBytesBounded(response, CATALOG_MAX_BYTES, "catalog.json");
  const catalog = await verifyAndParseCatalogBytes(catalogBytes, expectedCatalogSha);
  const actualCatalogSha = await sha256HexWeb(catalogBytes);

  const family = catalog.families.find((entry) => entry.name === familyName);
  if (!family) throw new Error("Selected family missing from catalog: " + familyName);
  const program = family.programs.find((entry) => entry.id === programId);
  if (!program) throw new Error("Selected program missing from catalog: " + programId);
  const artifactByName = new Map(family.artifacts.map((entry) => [entry.filename, entry]));
  const rawArtifact = artifactByName.get(program.wasm);
  const gzipArtifact = artifactByName.get(program.gzip);
  const assetBase = catalog.assetBase.endsWith("/") ? catalog.assetBase : catalog.assetBase + "/";

  const prepared = {
    ...program.prepared,
    copies: program.copies.map((file) => new URL(file.wasm, assetBase).href),
  };

  const fetchedUrls = [];
  let corruptSourceError = "";
  let httpSourceError = "";
  const runtime = createRuntime({
    workers: {
      fs: new URL(fsWorkerUrl, location.href),
      preview1: new URL(preview1WorkerUrl, location.href),
      notification: new URL(notificationWorkerUrl, location.href),
      processOwner: new URL(processOwnerWorkerUrl, location.href),
      ...(graphicsDisplay ? { display: new URL(displayWorkerUrl, location.href) } : {}),
    },
    filesystem: { storage: "memory" },
  });

  const loadWithErrorCapture = async (url, recordError) => {
    try {
      return await fetchVerifiedProgramBytes(
        assetBase,
        rawArtifact,
        gzipArtifact,
        transport,
        fetchedUrls,
        url,
      );
    } catch (error) {
      recordError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const packages = [
    defineProgramPackage({
      name: family.name,
      programs: [
        {
          path: program.path,
          aliases: Array.from(program.aliases || []),
          ...(program.argv0 ? { argv0: program.argv0 } : {}),
          prepared,
          source: async () => {
            const [wasmBytes] = await Promise.all([
              fetchVerifiedProgramBytes(assetBase, rawArtifact, gzipArtifact, transport, fetchedUrls),
              hydrateCatalogPayloadsForFamily(runtime.filesystem, catalog, family.name, fetchedUrls),
            ]);
            return wasmBytes;
          },
        },
      ],
    }),
    defineProgramPackage({
      name: "consumer-failure-check",
      programs: [
        {
          path: CORRUPT_PROBE_PATH,
          aliases: [],
          prepared,
          source: () =>
            loadWithErrorCapture(failureUrl, (message) => {
              corruptSourceError = message;
            }),
        },
        {
          path: HTTP_ERROR_PROBE_PATH,
          aliases: [],
          prepared,
          source: () =>
            loadWithErrorCapture(httpErrorUrl, (message) => {
              httpSourceError = message;
            }),
        },
      ],
    }),
  ];

  let installation;
  try {
    installation = await installPrograms(runtime, packages);
    const upfrontFetches = fetchedUrls.slice();
    if (upfrontFetches.length !== 0) {
      throw new Error("Lazy install unexpectedly fetched payloads: " + upfrontFetches.join(", "));
    }
    let command;
    try {
      const executeGuest = (graphicsOptions) =>
        runtime.run(commandPath, argv, {
          env: { PATH: "/usr/bin:/bin", ...extraEnv, ...(graphicsOptions ? graphicsOptions.displayEnv : {}) },
          ...(graphicsOptions ? { graphics: graphicsOptions.graphics } : {}),
          deadlineMs: 60_000,
        });
      const run = graphicsDisplay
        ? await withWaylandDisplay(runtime, executeGuest)
        : await executeGuest(null);
      const exitKind = run.exit ? run.exit.kind : NO_EXIT_KIND;
      command = {
        exitKind,
        status: exitKind === ORDINARY_EXIT_KIND ? run.exit.code : -1,
        stdout: decoder.decode(run.stdout.bytes),
        stderr: decoder.decode(run.stderr.bytes),
        stopRequested: run.stopRequested || null,
        startFailure: run.exit && run.exit.kind === "start-failed" ? JSON.stringify(run.exit.error) : "",
      };
    } catch (error) {
      command = {
        exitKind: RUN_THREW_EXIT_KIND,
        status: -1,
        stdout: "",
        stderr: "",
        stopRequested: null,
        startFailure: error instanceof Error ? error.message : String(error),
      };
    }

    const corruptProbe = await runCorruptPayloadProbe(
      runtime,
      CORRUPT_PROBE_PATH,
      () => corruptSourceError,
      ENCODED_SHA256_MISMATCH_PREFIX,
    );
    const httpProbe = await runCorruptPayloadProbe(
      runtime,
      HTTP_ERROR_PROBE_PATH,
      () => httpSourceError,
      ENCODED_SHA256_MISMATCH_PREFIX,
    );

    await installation.dispose();
    await runtime.dispose();
    return {
      isolated: crossOriginIsolated,
      support,
      catalogStatus: response.status,
      catalogSha256: actualCatalogSha,
      transport,
      upfrontFetches,
      fetchedUrls,
      command,
      failureRejected: corruptProbe.rejected,
      failureMessage: corruptProbe.message,
      httpErrorRejectedAsIntegrity: httpProbe.rejected,
      httpErrorMessage: httpSourceError || httpProbe.message,
      disposed: runtime.disposed,
    };
  } finally {
    await installation?.dispose().catch(() => {});
    if (!runtime.disposed) await runtime.dispose().catch(() => {});
  }
}

globalThis.registryQualification = qualify();
`
}

function installedRuntimeRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.resolve("@waffle-os/runtime")))
  while (!existsSync(resolve(directory, "package.json"))) {
    directory = dirname(directory)
  }
  return realpathSync(directory)
}

function ensureConsumerRuntimeLink(projectDir: string): void {
  const target = join(projectDir, "node_modules", "@waffle-os", "runtime")
  if (existsSync(target)) return
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(installedRuntimeRoot(), target, "dir")
}

/**
 * Build the isolated browser consumer page with `waffle()` from `@waffle-os/runtime/vite`
 * and public `@waffle-os/runtime/workers/*` exports.
 */
export async function buildConsumerViteSite(projectDir: string): Promise<string> {
  const root = resolve(projectDir)
  mkdirSync(root, { recursive: true })
  ensureConsumerRuntimeLink(root)
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "waffle-registry-consumer", private: true, type: "module" }, null, 2)}\n`,
  )
  writeFileSync(
    join(root, "index.html"),
    '<!doctype html><html><body><script type="module" src="/main.ts"></script></body></html>\n',
  )
  writeFileSync(join(root, "main.ts"), consumerEntrySource())
  const outDir = join(root, "dist")
  await viteBuild({
    root,
    logLevel: "silent",
    plugins: [waffle()],
    build: {
      outDir,
      emptyOutDir: true,
      target: "esnext",
    },
  })
  assert.ok(existsSync(join(outDir, "index.html")), "Vite build did not emit dist/index.html")
  return outDir
}

function serveIsolatedDist(siteDir: string) {
  const resolvedSite = resolve(siteDir)
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      const rel = pathname === "/" ? "index.html" : pathname.slice(1)
      const filePath = resolve(resolvedSite, rel)
      if (!filePath.startsWith(`${resolvedSite}/`)) {
        return new Response("Forbidden", { status: 403 })
      }
      if (!existsSync(filePath)) {
        return new Response("Not Found", { status: 404 })
      }
      return new Response(Bun.file(filePath), {
        headers: {
          "Content-Type": MIME_TYPES[extname(filePath)] ?? "application/octet-stream",
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
        },
      })
    },
  })
}

export function selectConsumerProgram(
  catalog: ProgramReleaseCatalog,
  familyName: string,
  programId: string,
): { readonly family: ReleaseFamily; readonly program: ReleaseProgram } {
  const family = catalog.families.find((entry) => entry.name === familyName)
  assert.ok(family, `Catalog missing family ${familyName}`)
  const program = family.programs.find((entry) => entry.id === programId)
  assert.ok(program, `Catalog family ${familyName} missing program ${programId}`)
  return { family, program }
}

function assertAllowedStderrOnly(stderr: string, allowedPatterns: readonly RegExp[]): void {
  let residual = stderr
  for (const pattern of allowedPatterns) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
    residual = residual.replace(new RegExp(pattern.source, flags), "")
  }
  assert.equal(
    residual.trim(),
    "",
    `Unexpected stderr diagnostics outside allowed patterns: ${JSON.stringify(residual)}`,
  )
}

function assertRunOutcome(
  command: ConsumerPageOutcome["command"],
  spec: ConsumerCommandSpec,
): void {
  assert.equal(
    command.status,
    spec.expectedStatus,
    `Unexpected command status: stderr=${command.stderr} startFailure=${command.startFailure}`,
  )
  if (spec.expectedStdout !== undefined) {
    assert.equal(command.stdout, spec.expectedStdout)
  }
  if (spec.expectedStdoutContains !== undefined) {
    assert.ok(
      command.stdout.includes(spec.expectedStdoutContains),
      `Expected stdout to include ${JSON.stringify(spec.expectedStdoutContains)}, got ${JSON.stringify(command.stdout)}`,
    )
  }
  if (spec.allowedStderrPatterns !== undefined) {
    assertAllowedStderrOnly(command.stderr, spec.allowedStderrPatterns)
    return
  }
  assert.equal(command.stderr, spec.expectedStderr ?? "")
}

function matchedRefusalReasons(
  stderr: string,
  expectation: Extract<ProbeExpectation, { readonly outcome: typeof PROBE_OUTCOME.REFUSE }>,
): readonly RefusalReason[] {
  const matched = new Set<RefusalReason>()
  if (stderr.includes(expectation.stderrContains)) {
    matched.add(expectation.reason)
  }
  for (const entry of KNOWN_REFUSAL_MARKERS) {
    if (stderr.includes(entry.marker)) {
      matched.add(entry.reason)
    }
  }
  return Array.from(matched).toSorted()
}

/**
 * A refusal is an honest, prompt failure: the guest exited on its own (no signal, start failure,
 * runtime exception or hang-cap stop) with the policy's status, and its stderr names one distinct
 * refusal reason matching the policy.
 */
export function assertCommandOutcome(
  command: ConsumerPageOutcome["command"],
  spec: ConsumerCommandSpec,
  expectation: ProbeExpectation,
): void {
  assertProbeExpectation(expectation, `${spec.family}/${spec.programId}`)
  assert.equal(
    command.stopRequested,
    null,
    `Command hit the hang cap (${command.stopRequested}) instead of exiting`,
  )
  assert.equal(
    command.exitKind,
    ORDINARY_EXIT_KIND,
    `Command did not exit normally (${command.exitKind}): stderr=${command.stderr} startFailure=${command.startFailure}`,
  )
  if (expectation.outcome === PROBE_OUTCOME.RUN) {
    assertRunOutcome(command, spec)
    return
  }
  assert.equal(
    command.status,
    expectation.status,
    `Refusal (${expectation.reason}) exited ${command.status}, expected ${expectation.status}`,
  )
  assert.ok(
    command.stderr.includes(expectation.stderrContains),
    `Refusal (${expectation.reason}) did not report ${JSON.stringify(expectation.stderrContains)} on stderr: ${JSON.stringify(command.stderr)}`,
  )
  const matchedReasons = matchedRefusalReasons(command.stderr, expectation)
  assert.deepEqual(
    matchedReasons,
    [expectation.reason],
    `Refusal (${expectation.reason}) matched contradictory refusal reasons [${matchedReasons.join(", ")}] on stderr: ${JSON.stringify(command.stderr)}`,
  )
}

function assertConsumerPageOutcome(
  outcome: ConsumerPageOutcome,
  options: ConsumerQualificationOptions,
): void {
  assert.equal(outcome.isolated, true, "Consumer page is not cross-origin isolated")
  assert.equal(outcome.support.worker, true, "probeRuntimeSupport: module worker failed")
  assert.equal(outcome.support.sharedArrayBuffer, true, "probeRuntimeSupport: no SAB")
  assert.equal(outcome.catalogStatus, 200, "Consumer catalog status")
  assert.equal(outcome.catalogSha256, options.catalogSha256, "Consumer catalog digest")
  assert.deepEqual(outcome.upfrontFetches, [], "Lazy install fetched payloads upfront")
  assert.ok(outcome.fetchedUrls.length > 0, "Expected lazy fetch on command execution")
  assertCommandOutcome(outcome.command, options.command, options.expectation)
  assert.equal(
    outcome.failureRejected,
    true,
    `Corrupt payload probe did not fail encoded SHA-256 check: ${outcome.failureMessage}`,
  )
  assert.ok(
    outcome.failureMessage.startsWith(ENCODED_SHA256_MISMATCH_PREFIX),
    `Expected encoded SHA-256 integrity mismatch message, got: ${outcome.failureMessage}`,
  )
  assert.equal(
    outcome.httpErrorRejectedAsIntegrity,
    false,
    `HTTP error probe must never pass as an integrity mismatch: ${outcome.httpErrorMessage}`,
  )
  assert.ok(
    outcome.httpErrorMessage.startsWith(HTTP_ERROR_PREFIX),
    `Expected HTTP error message from page probe, got: ${outcome.httpErrorMessage}`,
  )
  assert.equal(outcome.disposed, true, "Consumer runtime did not dispose cleanly")
}

function assertConsumerRunInputs(run: ConsumerQualificationRun): void {
  assert.ok(
    typeof run.failureUrl === "string" && run.failureUrl.trim().length > 0,
    "qualifyConsumer requires a non-empty failureUrl pointing at an altered-byte fixture",
  )
  assert.ok(
    typeof run.httpErrorUrl === "string" && run.httpErrorUrl.trim().length > 0,
    "qualifyConsumer requires a non-empty httpErrorUrl pointing at an HTTP error fixture",
  )
}

export async function runSingleConsumerProbe(
  browser: import("playwright").Browser,
  origin: string,
  engine: BrowserEngine,
  run: ConsumerQualificationRun,
): Promise<ConsumerQualificationResult> {
  const transport = run.transport ?? CONSUMER_TRANSPORT.RAW
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    const query = new URLSearchParams({
      catalog: run.catalogUrl,
      sha256: run.catalogSha256,
      transport,
      family: run.command.family,
      programId: run.command.programId,
      path: run.command.path,
      argv: JSON.stringify(run.command.argv),
      ...(run.command.env ? { env: JSON.stringify(run.command.env) } : {}),
      ...(run.command.graphicsDisplay ? { graphicsDisplay: "1" } : {}),
      failureUrl: run.failureUrl,
      httpErrorUrl: run.httpErrorUrl,
    })
    if (engine === BROWSER_ENGINE.CHROMIUM && run.command.graphicsDisplay) {
      await navigateTestPage(page, origin, NAVIGATION_TIMEOUT_MS)
      await verifyWebGpuAdapter(WEBGPU_ADAPTER_MODE.SWIFTSHADER, page)
    }
    await navigateTestPage(page, `${origin}/?${query.toString()}`, NAVIGATION_TIMEOUT_MS)
    await page.waitForFunction(() => "registryQualification" in globalThis, undefined, {
      timeout: 60_000,
    })
    const outcome = (await page.evaluate(
      () => (globalThis as { registryQualification?: Promise<unknown> }).registryQualification,
    )) as ConsumerPageOutcome
    assertConsumerPageOutcome(outcome, { ...run, engine })
    return { engine, version: browser.version(), ...outcome }
  } finally {
    await context.close()
  }
}

async function runConsumerProbeBatch(
  engine: BrowserEngine,
  origin: string,
  runs: readonly ConsumerQualificationRun[],
): Promise<ConsumerQualificationResult[]> {
  const playwright = await import("playwright")
  const needsSwiftShader =
    engine === BROWSER_ENGINE.CHROMIUM && runs.some((run) => run.command.graphicsDisplay === true)
  const launchOptions = needsSwiftShader
    ? {
        ...chromiumWebGpuLaunchOptions(WEBGPU_ADAPTER_MODE.SWIFTSHADER),
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      }
    : {
        headless: true,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      }
  const browser = await playwright[engine].launch(launchOptions)
  try {
    const results: ConsumerQualificationResult[] = []
    for (const run of runs) {
      results.push(await runSingleConsumerProbe(browser, origin, engine, run))
    }
    return results
  } finally {
    await browser.close()
  }
}

/**
 * Qualify one or more `waffle-program-release/6` catalog consumer probes against a single Vite
 * build and Playwright browser launch, isolating each probe in its own fresh BrowserContext.
 */
export async function qualifyConsumers(
  options: ConsumerQualificationBatchOptions,
): Promise<ConsumerQualificationResult[]> {
  assert.ok(options.runs.length > 0, "qualifyConsumers requires at least one consumer probe run")
  for (const run of options.runs) {
    assertConsumerRunInputs(run)
  }
  const scratchParent = options.scratchRoot ?? process.env.RUNNER_TEMP ?? tmpdir()
  mkdirSync(scratchParent, { recursive: true })
  const projectDir = mkdtempSync(join(scratchParent, "waffle-registry-consumer-"))
  let server: ReturnType<typeof Bun.serve> | undefined
  try {
    const siteDir = await buildConsumerViteSite(projectDir)
    server = serveIsolatedDist(siteDir)
    const origin = `http://127.0.0.1:${server.port}`
    return await runConsumerProbeBatch(options.engine, origin, options.runs)
  } finally {
    await server?.stop(true)
    rmSync(projectDir, { recursive: true, force: true })
  }
}

/**
 * Qualify a `waffle-program-release/6` catalog from an isolated browser page built with Vite
 * and `waffle()`. Verifies catalog digest before parse, bounded streaming reads, lazy install
 * with zero upfront fetches, raw or gzip companion payload verification, real command execution,
 * encoded SHA-256 integrity rejection on same-length corrupt payloads, distinct HTTP error
 * handling through the page, and clean disposal.
 */
export async function qualifyConsumer(
  options: ConsumerQualificationOptions,
): Promise<ConsumerQualificationResult> {
  const results = await qualifyConsumers({
    engine: options.engine,
    runs: [options],
    scratchRoot: options.scratchRoot,
  })
  return results[0]!
}
