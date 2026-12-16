import {
  BASH_PROGRAM_ID,
  DASH_PROGRAM_ID,
  FAMILY,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
  type BrowserEngine,
  type CanonicalFamily,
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
 * `refuse` asserts a non-zero exit, inside the hang cap, whose stderr names the refusal.
 */
export type ProbeExpectation =
  | { readonly outcome: typeof PROBE_OUTCOME.RUN }
  | {
      readonly outcome: typeof PROBE_OUTCOME.REFUSE
      readonly reason: RefusalReason
      readonly stderrContains: string
    }

export interface ConsumerCommandSpec {
  readonly family: string
  readonly programId: string
  readonly path: string
  readonly argv: readonly string[]
  readonly expectedStatus: number
  readonly expectedStdout?: string
  readonly expectedStdoutContains?: string
  readonly expectedStderr?: string
}

export interface ConsumerProbe extends ConsumerCommandSpec {
  readonly name: string
  readonly expect: Readonly<Record<BrowserEngine, ProbeExpectation>>
}

export interface FamilyQualificationPolicy {
  readonly probes: readonly ConsumerProbe[]
  readonly hardwareProfiles: readonly HardwareProfile[]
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
    hardwareProfiles: [],
  }
}

/** Per-family hosted-engine probe expectations and required lab hardware profiles. */
export const QUALIFICATION_POLICY_BY_FAMILY: Readonly<
  Record<CanonicalFamily, FamilyQualificationPolicy>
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
