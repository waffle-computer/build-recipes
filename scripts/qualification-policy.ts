import {
  BASH_PROGRAM_ID,
  BLENDER_CONTRACT,
  BLENDER_PROGRAM_ID,
  BTOP_PROGRAM_ID,
  DASH_PROGRAM_ID,
  FAMILY,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
  STRINGS_PROGRAM_ID,
  type BrowserEngine,
  type KnownFamily,
} from "../tools/release-schema.ts"

export const PROBE_OUTCOME = { RUN: "run", REFUSE: "refuse" } as const
export type ProbeOutcome = (typeof PROBE_OUTCOME)[keyof typeof PROBE_OUTCOME]

/** Named reasons a program may honestly refuse to run on a hosted engine. */
export const REFUSAL_REASON = {
  WEBGPU_UNAVAILABLE: "webgpu-unavailable",
  GL_FLOOR: "gl-floor",
  MEMORY_ADMISSION: "memory-admission",
} as const
export type RefusalReason = (typeof REFUSAL_REASON)[keyof typeof REFUSAL_REASON]

/** Lab hardware whose receipts release assembly can require for a family. */
export const HARDWARE_PROFILE = {
  PC_NVIDIA_VULKAN: "pc-nvidia-vulkan",
  M1_METAL: "m1-metal",
} as const
export type HardwareProfile = (typeof HARDWARE_PROFILE)[keyof typeof HARDWARE_PROFILE]

/**
 * A hosted-engine expectation for one probe. `run` asserts the command's status and output;
 * `refuse` asserts an ordinary exit, inside the hang cap, with the named non-zero status and a
 * stderr that names the refusal. Signals, start failures and runtime exceptions never qualify.
 */
export type ProbeExpectation =
  | { readonly outcome: typeof PROBE_OUTCOME.RUN }
  | {
      readonly outcome: typeof PROBE_OUTCOME.REFUSE
      readonly reason: RefusalReason
      readonly status: number
      readonly stderrContains: string
    }

/** The runtime's exit kind for a guest that returned from `main` or called `exit`. */
export const ORDINARY_EXIT_KIND = "exited"
/** Recorded when `runtime.run()` itself threw, so no guest exit exists. */
export const RUN_THREW_EXIT_KIND = "run-threw"
/** Recorded when the runtime reported no exit at all. */
export const NO_EXIT_KIND = "none"

const REFUSAL_REASON_SET: ReadonlySet<string> = new Set(Object.values(REFUSAL_REASON))

/** Reject refusal expectations that a crash, a clean exit or any stderr could satisfy. */
export function assertProbeExpectation(expectation: ProbeExpectation, label: string): void {
  if (expectation.outcome === PROBE_OUTCOME.RUN) return
  if (!REFUSAL_REASON_SET.has(expectation.reason)) {
    throw new Error(`${label}: unknown refusal reason "${expectation.reason}"`)
  }
  if (!Number.isSafeInteger(expectation.status) || expectation.status <= 0) {
    throw new Error(`${label}: refusal status must be a positive exit code`)
  }
  if (expectation.stderrContains.trim().length === 0) {
    throw new Error(`${label}: refusal must name a non-empty stderr marker`)
  }
}

export function refuseExpectation(
  reason: RefusalReason,
  status: number,
  stderrContains: string,
): ProbeExpectation {
  const expectation: ProbeExpectation = {
    outcome: PROBE_OUTCOME.REFUSE,
    reason,
    status,
    stderrContains,
  }
  assertProbeExpectation(expectation, `refusal (${reason})`)
  return expectation
}

export const BLENDER_HARDWARE_GL_CHECKS = [
  "glVersionAtLeast43",
  "shaderStorageBlocksAtLeast12",
  "arbShaderDrawParameters",
  "arbClipControl",
] as const

/** The hardware suite whose counts come only from a scored scene matrix (`scene-matrix.ts`). */
export const SCENE_MATRIX_SUITE = "eevee-render"

export const BLENDER_HARDWARE_SUITES = [
  "gui-first-light",
  "workbench-modeling",
  SCENE_MATRIX_SUITE,
] as const

export const BLENDER_BACKGROUND_PROBE = "background"
export const BLENDER_GUI_PROBE = "gui-refusal"

export const BLENDER_GL_FLOOR_MARKER =
  "GHOST_ContextWink: Blender needs OpenGL 4.3, this WebGPU adapter supports"
export const BLENDER_WEBGPU_UNAVAILABLE_MARKER =
  "GHOST_ContextWink: no OpenGL: no WebGPU adapter or device"

/**
 * Documented non-fatal Blender background stderr diagnostics for features excluded on WASI:
 * 1. Missing host Python subprocess binary (`/usr/bin/python`) warning for `multiprocessing`.
 * 2. Built-in `bl_pkg` add-on registration failing to import excluded `_multiprocessing`.
 * Any other stderr text or Python traceback fails qualification.
 */
export const BLENDER_ALLOWED_BACKGROUND_STDERR: readonly RegExp[] = [
  /^Unable to find the Python binary, the multiprocessing module may not be functional!\r?\n?/gm,
  /^Traceback \(most recent call last\):\r?\n  File "\/usr\/share\/blender\/5\.2\/scripts\/modules\/addon_utils\.py", line \d+, in enable\r?\n(?:    [^\r\n]+\r?\n)+  File "\/usr\/share\/blender\/5\.2\/scripts\/addons_core\/bl_pkg\/__init__\.py", line \d+, in register\r?\n(?:    [^\r\n]+\r?\n)+(?:  File "\/(?:usr\/share\/blender\/5\.2\/scripts|usr\/local\/lib\/python3\.15\/multiprocessing)\/[^\r\n]+\r?\n(?:    [^\r\n]+\r?\n)+)*ModuleNotFoundError: Unsupported platform for standard library module '_multiprocessing'\r?\n?/gm,
]

export interface ConsumerCommandSpec {
  readonly family: string
  readonly programId: string
  readonly path: string
  readonly argv: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly graphicsDisplay?: boolean
  readonly expectedStatus: number
  readonly expectedStdout?: string
  readonly expectedStdoutContains?: string
  readonly expectedStderr?: string
  /** Patterns matching strictly understood non-fatal diagnostics; all residual stderr must be empty. */
  readonly allowedStderrPatterns?: readonly RegExp[]
}

export interface ConsumerProbe extends ConsumerCommandSpec {
  readonly name: string
  readonly expect: Readonly<Record<BrowserEngine, ProbeExpectation>>
}

/** The two images that `run-scenes.py` compares every frame with. */
export const COMPARISON_SIDES = ["reference", "native"] as const
export type ComparisonSide = (typeof COMPARISON_SIDES)[number]

/** How far a known failure is off. More than this fails the suite, also in a comparison that passes. */
export interface RecordedDifference {
  /** Pixels over the threshold. */
  readonly failingPixels: number
  /** In steps of an 8-bit channel. */
  readonly largestDifference: number
}

/**
 * One defect that a receipt may name instead of failing, on this profile, suite and adapter only.
 * Without `scene` it permits skips, each with an attribution of every failing pixel. With `scene` it
 * covers that scene alone, up to the recorded difference, and no attribution. Neither ever counts
 * as passed. Delete the entry once the defect is fixed: a named scene that passes stops the check.
 *
 * `scene.lostWork` permits work that Wink drops in that scene. A run must lose exactly what the
 * entries name, message by message, so one loss more or less, or for another reason, refuses it.
 */
export interface KnownLimitation {
  readonly id: string
  readonly reason: string
  readonly profile: HardwareProfile
  readonly suite: string
  readonly adapter: { readonly vendor: string; readonly architecture: string }
  readonly scene?: {
    /** Category and scene, such as `integrator/shading_offset`. */
    readonly test: string
    readonly recorded: Readonly<Record<ComparisonSide, RecordedDifference>>
    /** Every line of the launch's log that `lostWork` in `wink-log.ts` finds, once per loss. */
    readonly lostWork?: readonly [string, ...string[]]
  }
}

/**
 * Lab hardware a release requires: one receipt per profile, each carrying every named GL check
 * (passing) and every named suite (with passing tests and no failures). `sceneInventorySha256`
 * pins the complete scene plan per profile, which each receipt must name, and makes
 * `SCENE_MATRIX_SUITE` scored from a matrix run.
 * `knownLimitations` are the only grants for a test that did not pass.
 */
export interface HardwareRequirement {
  readonly profiles: readonly HardwareProfile[]
  readonly glChecks: readonly string[]
  readonly suites: readonly string[]
  readonly sceneInventorySha256?: Readonly<Record<HardwareProfile, string>>
  readonly knownLimitations?: readonly KnownLimitation[]
}

export interface FamilyQualificationPolicy {
  readonly probes: readonly ConsumerProbe[]
  readonly hardware: HardwareRequirement
}

export const NO_HARDWARE_REQUIREMENT: HardwareRequirement = {
  profiles: [],
  glChecks: [],
  suites: [],
}

export const RUN_EXPECTATION: ProbeExpectation = { outcome: PROBE_OUTCOME.RUN }
export const SMOKE_PROBE = "smoke"

function hostedRunPolicy(command: ConsumerCommandSpec): FamilyQualificationPolicy {
  return {
    probes: [
      {
        ...command,
        name: SMOKE_PROBE,
        expect: { chromium: RUN_EXPECTATION, firefox: RUN_EXPECTATION, webkit: RUN_EXPECTATION },
      },
    ],
    hardware: NO_HARDWARE_REQUIREMENT,
  }
}

/** Per-family hosted-engine probe expectations and required lab hardware profiles. */
export const QUALIFICATION_POLICY_BY_FAMILY: Readonly<
  Record<KnownFamily, FamilyQualificationPolicy>
> = {
  [FAMILY.AWK]: hostedRunPolicy({
    family: FAMILY.AWK,
    programId: "awk",
    path: "/usr/bin/awk",
    argv: ['BEGIN { print "consumer-ok" }'],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  }),
  [FAMILY.BASH]: hostedRunPolicy({
    family: FAMILY.BASH,
    programId: BASH_PROGRAM_ID,
    path: "/usr/bin/bash",
    argv: ["-c", "echo consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  }),
  [FAMILY.BINUTILS]: hostedRunPolicy({
    family: FAMILY.BINUTILS,
    programId: STRINGS_PROGRAM_ID,
    path: "/usr/bin/strings",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "GNU strings (GNU Binutils) 2.47",
  }),
  [FAMILY.BLENDER]: {
    probes: [
      {
        name: BLENDER_BACKGROUND_PROBE,
        family: FAMILY.BLENDER,
        programId: BLENDER_PROGRAM_ID,
        path: BLENDER_CONTRACT.installPath,
        argv: [
          "-b",
          "--factory-startup",
          "--python-exit-code",
          "1",
          "--python-expr",
          'import bpy, os, requests, attrs, sysconfig; print("consumer-ok", bpy.app.version_string, bpy.utils.resource_path("SYSTEM"), os.__file__, requests.__file__, sysconfig.get_config_var("Py_DEBUG") is not None)',
        ],
        env: { HOME: "/tmp", TMPDIR: "/tmp", LANG: "C.UTF-8" },
        expectedStatus: 0,
        expectedStdoutContains: `consumer-ok 5.2.6 LTS ${BLENDER_CONTRACT.resourcesMountPath} /usr/local/lib/python3.15/os.py ${BLENDER_CONTRACT.resourcesMountPath}/site-packages/requests/__init__.py True`,
        allowedStderrPatterns: BLENDER_ALLOWED_BACKGROUND_STDERR,
        expect: {
          chromium: RUN_EXPECTATION,
          firefox: RUN_EXPECTATION,
          webkit: RUN_EXPECTATION,
        },
      },
      {
        name: BLENDER_GUI_PROBE,
        family: FAMILY.BLENDER,
        programId: BLENDER_PROGRAM_ID,
        path: BLENDER_CONTRACT.installPath,
        argv: ["--factory-startup"],
        env: { HOME: "/tmp", TMPDIR: "/tmp", LANG: "C.UTF-8" },
        graphicsDisplay: true,
        expectedStatus: 1,
        expect: {
          chromium: refuseExpectation(REFUSAL_REASON.GL_FLOOR, 1, BLENDER_GL_FLOOR_MARKER),
          firefox: refuseExpectation(
            REFUSAL_REASON.WEBGPU_UNAVAILABLE,
            1,
            BLENDER_WEBGPU_UNAVAILABLE_MARKER,
          ),
          webkit: refuseExpectation(
            REFUSAL_REASON.WEBGPU_UNAVAILABLE,
            1,
            BLENDER_WEBGPU_UNAVAILABLE_MARKER,
          ),
        },
      },
    ],
    hardware: {
      profiles: [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
      glChecks: BLENDER_HARDWARE_GL_CHECKS,
      suites: BLENDER_HARDWARE_SUITES,
      /*
       * Blender 5.2.6 plans 499 scenes. Native Metal excludes three of them and native NVIDIA GL
       * excludes shadow/shadow_min_pool_size. `scene-matrix.ts` documents what the digests cover.
       */
      sceneInventorySha256: {
        [HARDWARE_PROFILE.PC_NVIDIA_VULKAN]:
          "5292de61c3665904b42244f9f35aa14dfe588e88c248dbef6e95e020c61dcaab",
        [HARDWARE_PROFILE.M1_METAL]:
          "040bf64cf54c04c3ae494b1e4987da2ffd10b1a22f708be78ad94bae179c04f9",
      },
      knownLimitations: [
        /*
         * Measured on an RTX 3060 Ti with 64 samples. The rounding was traced in ten texels of an
         * earlier build, some of them among its 20 failing pixels, which include these 18. The others
         * are assumed to have the same cause. That build had no failing pixel against desktop Blender
         * on Vulkan.
         */
        {
          id: "rtx-shading-offset-rounding",
          reason:
            "Blender's screen-space trace subtracts two computations of the same depth, and on this GPU WebGPU and Vulkan can round them apart where OpenGL does not, so some rays drop their first hit. When this was recorded, 18 pixels were over the limit where 13 are allowed.",
          profile: HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "nvidia", architecture: "ampere" },
          scene: {
            test: "integrator/shading_offset",
            recorded: {
              reference: { failingPixels: 18, largestDifference: 15 },
              native: { failingPixels: 18, largestDifference: 15 },
            },
          },
        },
        {
          id: "rtx-hair-close-up-thin-lines",
          reason:
            "Wink draws lines one pixel wide by the GPU's own rule and not by OpenGL's, so the hairs cover other pixels.",
          profile: HARDWARE_PROFILE.PC_NVIDIA_VULKAN,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "nvidia", architecture: "ampere" },
          scene: {
            test: "hair/hair_close_up",
            recorded: {
              reference: { failingPixels: 227, largestDifference: 24 },
              native: { failingPixels: 227, largestDifference: 24 },
            },
          },
        },
        /* With OpenGL's rule in a trial, 51 pixels were left. All but one touched a depth fault, fixed since. */
        {
          id: "m1-hair-close-up-thin-lines",
          reason:
            "Wink draws lines one pixel wide by Metal's own rule and not by OpenGL's, so the hairs cover other pixels. Metal also places a line that a second shader draws at a slightly different depth, so the second pass loses parts of them.",
          profile: HARDWARE_PROFILE.M1_METAL,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "apple", architecture: "metal-3" },
          scene: {
            test: "hair/hair_close_up",
            recorded: {
              reference: { failingPixels: 945, largestDifference: 73 },
              native: { failingPixels: 946, largestDifference: 73 },
            },
          },
        },
        /* The same tie as on the RTX: all 18 pixels there are wrong here too, in the same direction. */
        {
          id: "m1-shading-offset-rounding",
          reason:
            "Blender's screen-space trace subtracts two computations of the same depth, and WebGPU can round them apart where desktop Blender does not, so some rays drop their first hit.",
          profile: HARDWARE_PROFILE.M1_METAL,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "apple", architecture: "metal-3" },
          scene: {
            test: "integrator/shading_offset",
            recorded: {
              reference: { failingPixels: 40, largestDifference: 23 },
              native: { failingPixels: 40, largestDifference: 23 },
            },
          },
        },
        {
          id: "m1-true-displacement-image-metal",
          reason:
            "Blender's own Metal backend on this GPU misses the reference by about as much, 33 pixels with a largest difference of 30, and this frame passes against it.",
          profile: HARDWARE_PROFILE.M1_METAL,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "apple", architecture: "metal-3" },
          scene: {
            test: "displacement/true_displacement_image",
            recorded: {
              reference: { failingPixels: 32, largestDifference: 30 },
              native: { failingPixels: 0, largestDifference: 6 },
            },
          },
        },
        {
          id: "m1-lightprobe-planar-native-metal",
          reason:
            "This frame passes against the reference. Blender's own Metal backend on this GPU misses the reference by 72 pixels with a largest difference of 52, so the comparison with it fails.",
          profile: HARDWARE_PROFILE.M1_METAL,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "apple", architecture: "metal-3" },
          scene: {
            test: "lightprobe/lightprobe_planar",
            recorded: {
              reference: { failingPixels: 0, largestDifference: 3 },
              native: { failingPixels: 74, largestDifference: 52 },
            },
          },
        },
        /* The second message names a line of the driver, so a new driver can need a new entry. */
        {
          id: "m1-vector-displacement-tangent-storage-buffers",
          reason:
            "One of the scene's compute shaders needs 11 storage buffers and WebGPU allows 10 on this GPU, so Wink drops the dispatch.",
          profile: HARDWARE_PROFILE.M1_METAL,
          suite: SCENE_MATRIX_SUITE,
          adapter: { vendor: "apple", architecture: "metal-3" },
          scene: {
            test: "displacement/vector_displacement_tangent",
            recorded: {
              reference: { failingPixels: 2097, largestDifference: 50 },
              native: { failingPixels: 2120, largestDifference: 50 },
            },
            lostWork: [
              "wink-gl: warning: dispatch declined (11 storage buffers, the device takes 10 per stage)",
              "wink-gl: warning: declined at gex_wgpu_gs_draw_slice:47173",
            ],
          },
        },
      ],
    },
  },
  [FAMILY.BTOP]: hostedRunPolicy({
    family: FAMILY.BTOP,
    programId: BTOP_PROGRAM_ID,
    path: "/usr/bin/btop",
    argv: ["-V"],
    expectedStatus: 0,
    expectedStdout: "btop version: \x1b[1m1.4.5\x1b[0m\n",
  }),
  [FAMILY.FASTFETCH]: hostedRunPolicy({
    family: FAMILY.FASTFETCH,
    programId: FAMILY.FASTFETCH,
    path: "/usr/bin/fastfetch",
    argv: ["--version-raw"],
    expectedStatus: 0,
    expectedStdout: "2.73.1\n",
  }),
  [FAMILY.FILE]: hostedRunPolicy({
    family: FAMILY.FILE,
    programId: FAMILY.FILE,
    path: "/usr/bin/file",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdout: "file-5.48\nmagic file from /usr/share/misc/magic\n",
  }),
  [FAMILY.COREUTILS]: hostedRunPolicy({
    family: FAMILY.COREUTILS,
    programId: "echo",
    path: "/usr/bin/echo",
    argv: ["consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  }),
  [FAMILY.DASH]: hostedRunPolicy({
    family: FAMILY.DASH,
    programId: DASH_PROGRAM_ID,
    path: "/usr/bin/dash",
    argv: ["-c", "echo consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  }),
  [FAMILY.DIFFUTILS]: hostedRunPolicy({
    family: FAMILY.DIFFUTILS,
    programId: "diff",
    path: "/usr/bin/diff",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "diff",
  }),
  [FAMILY.FINDUTILS]: hostedRunPolicy({
    family: FAMILY.FINDUTILS,
    programId: "find",
    path: "/usr/bin/find",
    argv: ["/", "-maxdepth", "0"],
    expectedStatus: 0,
    expectedStdout: "/\n",
  }),
  [FAMILY.GIT_WASI]: hostedRunPolicy({
    family: FAMILY.GIT_WASI,
    programId: "git",
    path: "/usr/bin/git",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "git version",
  }),
  [FAMILY.GZIP]: hostedRunPolicy({
    family: FAMILY.GZIP,
    programId: FAMILY.GZIP,
    path: "/usr/bin/gzip",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "gzip 1.15",
  }),
  [FAMILY.GREP]: hostedRunPolicy({
    family: FAMILY.GREP,
    programId: FAMILY.GREP,
    path: "/usr/bin/grep",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "grep -P uses PCRE2 10.50",
  }),
  [FAMILY.HOSTCTL]: hostedRunPolicy({
    family: FAMILY.HOSTCTL,
    programId: HOSTCTL_PROGRAM_ID,
    path: "/usr/bin/hostctl",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "waffle-hostctl",
  }),
  [FAMILY.INIT]: hostedRunPolicy({
    family: FAMILY.INIT,
    programId: INIT_PROGRAM_ID,
    path: "/sbin/init",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "waffle-init",
  }),
  [FAMILY.JQ]: hostedRunPolicy({
    family: FAMILY.JQ,
    programId: "jq",
    path: "/usr/bin/jq",
    argv: ["-n", '"consumer-ok"'],
    expectedStatus: 0,
    expectedStdout: '"consumer-ok"\n',
  }),
  [FAMILY.LESS]: hostedRunPolicy({
    family: FAMILY.LESS,
    programId: FAMILY.LESS,
    path: "/usr/bin/less",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "less 710",
  }),
  [FAMILY.MAKE]: hostedRunPolicy({
    family: FAMILY.MAKE,
    programId: FAMILY.MAKE,
    path: "/usr/bin/make",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "GNU Make 4.4.1",
  }),
  [FAMILY.PATCH]: hostedRunPolicy({
    family: FAMILY.PATCH,
    programId: FAMILY.PATCH,
    path: "/usr/bin/patch",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "GNU patch 2.8",
  }),
  [FAMILY.LIBARCHIVE]: hostedRunPolicy({
    family: FAMILY.LIBARCHIVE,
    programId: "unzip",
    path: "/usr/bin/unzip",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "libarchive 3.8.12",
  }),
  [FAMILY.PYTHON]: hostedRunPolicy({
    family: FAMILY.PYTHON,
    programId: "python",
    path: "/usr/bin/python",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdout: "Python 3.15.2\n",
  }),
  [FAMILY.RIPGREP]: hostedRunPolicy({
    family: FAMILY.RIPGREP,
    programId: "rg",
    path: "/usr/bin/rg",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "ripgrep",
  }),
  [FAMILY.SED]: hostedRunPolicy({
    family: FAMILY.SED,
    programId: FAMILY.SED,
    path: "/usr/bin/sed",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "sed (GNU sed) 4.9",
  }),
  [FAMILY.SQLITE3]: hostedRunPolicy({
    family: FAMILY.SQLITE3,
    programId: FAMILY.SQLITE3,
    path: "/usr/bin/sqlite3",
    // The probe has no HOME, and SQLite warns when it looks for a start-up file there.
    argv: ["-noinit", ":memory:", "SELECT sqlite_version()"],
    expectedStatus: 0,
    expectedStdout: "3.55.0\n",
  }),
  [FAMILY.TAR]: hostedRunPolicy({
    family: FAMILY.TAR,
    programId: "tar",
    path: "/usr/bin/tar",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "bsdtar",
  }),
  [FAMILY.TREE]: hostedRunPolicy({
    family: FAMILY.TREE,
    programId: FAMILY.TREE,
    path: "/usr/bin/tree",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "tree v2.3.2",
  }),
  [FAMILY.UTIL_LINUX]: hostedRunPolicy({
    family: FAMILY.UTIL_LINUX,
    programId: "column",
    path: "/usr/bin/column",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdout: "column from util-linux 2.42.4\n",
  }),
  [FAMILY.XAN]: hostedRunPolicy({
    family: FAMILY.XAN,
    programId: FAMILY.XAN,
    path: "/usr/bin/xan",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "0.61.0",
  }),
  [FAMILY.YQ]: hostedRunPolicy({
    family: FAMILY.YQ,
    programId: FAMILY.YQ,
    path: "/usr/bin/yq",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "v4.55.1",
  }),
}

export interface KnownRefusalMarker {
  readonly reason: RefusalReason
  readonly marker: string
}

function appendProbeRefusalMarkers(
  probe: ConsumerProbe,
  seen: Set<string>,
  markers: KnownRefusalMarker[],
): void {
  for (const expectation of Object.values(probe.expect)) {
    if (expectation.outcome !== PROBE_OUTCOME.REFUSE) continue
    const key = `${expectation.reason}\0${expectation.stderrContains}`
    if (seen.has(key)) continue
    seen.add(key)
    markers.push({ reason: expectation.reason, marker: expectation.stderrContains })
  }
}

export function collectKnownRefusalMarkers(
  policyByFamily: Readonly<
    Record<string, FamilyQualificationPolicy>
  > = QUALIFICATION_POLICY_BY_FAMILY,
): readonly KnownRefusalMarker[] {
  const seen = new Set<string>()
  const markers: KnownRefusalMarker[] = []
  for (const policy of Object.values(policyByFamily)) {
    for (const probe of policy.probes) {
      appendProbeRefusalMarkers(probe, seen, markers)
    }
  }
  return markers
}

/** Distinct refusal markers declared across all family policies, used to detect contradictory refusals. */
export const KNOWN_REFUSAL_MARKERS: readonly KnownRefusalMarker[] = collectKnownRefusalMarkers()
