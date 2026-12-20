import {
  BASH_PROGRAM_ID,
  BLENDER_CONTRACT,
  BLENDER_PROGRAM_ID,
  BTOP_PROGRAM_ID,
  DASH_PROGRAM_ID,
  FAMILY,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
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

export const BLENDER_HARDWARE_SUITES = [
  "gui-first-light",
  "workbench-modeling",
  "eevee-render",
] as const

export const BLENDER_BACKGROUND_PROBE = "background"
export const BLENDER_GUI_PROBE = "gui-refusal"

export interface ConsumerCommandSpec {
  readonly family: string
  readonly programId: string
  readonly path: string
  readonly argv: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly expectedStatus: number
  readonly expectedStdout?: string
  readonly expectedStdoutContains?: string
  readonly expectedStderr?: string
  readonly expectedStderrContains?: string
}

export interface ConsumerProbe extends ConsumerCommandSpec {
  readonly name: string
  readonly expect: Readonly<Record<BrowserEngine, ProbeExpectation>>
}

/**
 * Lab hardware a release requires: one receipt per profile, each carrying every named GL check
 * (passing) and every named suite (with passing tests and no failures).
 */
export interface HardwareRequirement {
  readonly profiles: readonly HardwareProfile[]
  readonly glChecks: readonly string[]
  readonly suites: readonly string[]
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
          "--python-expr",
          'import bpy, requests, attrs; print("consumer-ok", bpy.app.version_string, bpy.utils.resource_path("SYSTEM"))',
        ],
        env: { HOME: "/tmp", TMPDIR: "/tmp", LANG: "C.UTF-8" },
        expectedStatus: 0,
        expectedStdoutContains: `consumer-ok 5.2.6 LTS ${BLENDER_CONTRACT.resourcesMountPath}`,
        expectedStderrContains: "",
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
        expectedStatus: 1,
        expect: {
          chromium: refuseExpectation(REFUSAL_REASON.GL_FLOOR, 1, "GHOST"),
          firefox: refuseExpectation(REFUSAL_REASON.WEBGPU_UNAVAILABLE, 1, "GHOST"),
          webkit: refuseExpectation(REFUSAL_REASON.WEBGPU_UNAVAILABLE, 1, "GHOST"),
        },
      },
    ],
    hardware: {
      profiles: [HARDWARE_PROFILE.PC_NVIDIA_VULKAN, HARDWARE_PROFILE.M1_METAL],
      glChecks: BLENDER_HARDWARE_GL_CHECKS,
      suites: BLENDER_HARDWARE_SUITES,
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
  [FAMILY.GREP]: hostedRunPolicy({
    family: FAMILY.GREP,
    programId: "grep",
    path: "/usr/bin/grep",
    argv: ["-V"],
    expectedStatus: 0,
    expectedStdoutContains: "grep",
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
    programId: "sed",
    path: "/usr/bin/sed",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "sed",
  }),
  [FAMILY.TAR]: hostedRunPolicy({
    family: FAMILY.TAR,
    programId: "tar",
    path: "/usr/bin/tar",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "bsdtar",
  }),
}
