import assert from "node:assert/strict"
import { test } from "bun:test"
import {
  BROWSER_ENGINES,
  FAMILY,
  FAMILY_PAYLOAD_REQUIRES,
  FAMILY_PAYLOADS,
  PYTHON_STDLIB_PAYLOAD,
} from "../tools/release-schema.ts"
import {
  expectedConsumerPayloadFilenames,
  requiredConsumerProbes,
  verifyConsumerQualificationEntries,
  type ConsumerPayloadExpectations,
  type QualificationPolicyTable,
} from "./browser-qualification-receipt.ts"
import { assertCommandOutcome } from "./program-registry-consumer.ts"
import {
  BLENDER_BACKGROUND_PROBE,
  BLENDER_GUI_PROBE,
  NO_HARDWARE_REQUIREMENT,
  ORDINARY_EXIT_KIND,
  QUALIFICATION_POLICY_BY_FAMILY,
  REFUSAL_REASON,
  refuseExpectation,
  RUN_EXPECTATION,
} from "./qualification-policy.ts"

test("every hosted engine requires btop smoke evidence and rejects a stale version", () => {
  const families = [FAMILY.BTOP]
  const [smoke] = requiredConsumerProbes(families)
  assert.ok(smoke)
  const command = {
    exitKind: ORDINARY_EXIT_KIND,
    status: 0,
    stdout: "btop version: \x1b[1m1.4.5\x1b[0m\n",
    stderr: "",
    stopRequested: null,
    startFailure: "",
  }
  const stale = { ...command, stdout: command.stdout.replace("1.4.5", "1.4.4") }
  for (const engine of BROWSER_ENGINES) {
    assert.throws(
      () => verifyConsumerQualificationEntries([], engine, families),
      /missing required probes: btop\/smoke/,
    )
    const expectation = smoke.probe.expect[engine]
    assertCommandOutcome(command, smoke.probe, expectation)
    assert.throws(() => assertCommandOutcome(stale, smoke.probe, expectation))
  }
})

test("verifies multi-probe run+refuse receipts with own non-root payloads and cross-family requires", () => {
  const glFloor = refuseExpectation(REFUSAL_REASON.GL_FLOOR, 1, "GL 4.3 required")
  const memRefuse = refuseExpectation(REFUSAL_REASON.MEMORY_ADMISSION, 2, "memory admission")
  const awkBase = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.AWK].probes[0]!
  const policy: QualificationPolicyTable = {
    ...QUALIFICATION_POLICY_BY_FAMILY,
    [FAMILY.AWK]: {
      probes: [
        {
          ...awkBase,
          name: "background",
          expect: { chromium: RUN_EXPECTATION, firefox: RUN_EXPECTATION, webkit: memRefuse },
        },
        {
          ...awkBase,
          name: "gui",
          expect: { chromium: glFloor, firefox: glFloor, webkit: memRefuse },
        },
      ],
      hardware: NO_HARDWARE_REQUIREMENT,
    },
  }
  const payloadExpectations: ConsumerPayloadExpectations = {
    payloadsByFamily: {
      ...FAMILY_PAYLOADS,
      [FAMILY.AWK]: [{ name: "resources", mountPath: "/usr/share/blender/5.2" }],
    },
    requiresByFamily: {
      ...FAMILY_PAYLOAD_REQUIRES,
      [FAMILY.AWK]: [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }],
    },
  }
  assert.deepEqual(expectedConsumerPayloadFilenames(FAMILY.AWK, payloadExpectations), [
    "awk-resources.tgz",
    "python-stdlib.tgz",
  ])

  const transport = (
    kind: "raw" | "gzip",
    expectation: typeof RUN_EXPECTATION | typeof glFloor,
    status: number,
    fetchedUrls: readonly string[],
  ) => ({
    transport: kind,
    expectation,
    exitKind: ORDINARY_EXIT_KIND,
    status,
    fetchedUrls,
    failureRejected: true,
    failureMessage: "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch: a !== b",
    httpErrorRejectedAsIntegrity: false,
    httpErrorMessage: "HTTP_ERROR: Payload fetch failed: HTTP 404",
    disposed: true,
  })
  const fullUrls = (programFile: string) => [
    `http://127.0.0.1/assets/${programFile}`,
    "http://127.0.0.1/assets/awk-resources.tgz",
    "http://127.0.0.1/assets/python-stdlib.tgz",
  ]
  const validEntries = [
    {
      family: FAMILY.AWK,
      probe: "background",
      programId: "awk",
      raw: transport("raw", RUN_EXPECTATION, 0, fullUrls("awk.wasm")),
      gzip: transport("gzip", RUN_EXPECTATION, 0, fullUrls("awk.wasm.gz")),
    },
    {
      family: FAMILY.AWK,
      probe: "gui",
      programId: "awk",
      raw: transport("raw", glFloor, 1, fullUrls("awk.wasm")),
      gzip: transport("gzip", glFloor, 1, fullUrls("awk.wasm.gz")),
    },
  ]

  const verified = verifyConsumerQualificationEntries(
    validEntries,
    "chromium",
    [FAMILY.AWK],
    policy,
    payloadExpectations,
  )
  assert.equal(verified.length, 2)

  // Omitting either own non-root payload or cross-family required payload fails closed.
  const missingCrossFamily = [
    {
      ...validEntries[0]!,
      raw: transport("raw", RUN_EXPECTATION, 0, [
        "http://127.0.0.1/assets/awk.wasm",
        "http://127.0.0.1/assets/awk-resources.tgz",
      ]),
    },
    validEntries[1]!,
  ]
  assert.throws(
    () =>
      verifyConsumerQualificationEntries(
        missingCrossFamily,
        "chromium",
        [FAMILY.AWK],
        policy,
        payloadExpectations,
      ),
    /missing expected artifacts: python-stdlib\.tgz/,
  )

  const extraUnexpected = [
    {
      ...validEntries[0]!,
      raw: transport(
        "raw",
        RUN_EXPECTATION,
        0,
        fullUrls("awk.wasm").concat("http://127.0.0.1/assets/btop-home-defaults.tgz"),
      ),
    },
    validEntries[1]!,
  ]
  assert.throws(
    () =>
      verifyConsumerQualificationEntries(
        extraUnexpected,
        "chromium",
        [FAMILY.AWK],
        policy,
        payloadExpectations,
      ),
    /does not match expected artifact "awk\.wasm"/,
  )
})

test("blender qualification policy requires blender-resources.tgz, python-stdlib.tgz, and hardware profiles", () => {
  assert.deepEqual(expectedConsumerPayloadFilenames(FAMILY.BLENDER), [
    "blender-resources.tgz",
    "python-stdlib.tgz",
  ])
  const probes = requiredConsumerProbes([FAMILY.BLENDER, FAMILY.PYTHON])
  assert.deepEqual(
    probes.map(({ family, probe }) => `${family}/${probe.name}`),
    [`blender/${BLENDER_BACKGROUND_PROBE}`, `blender/${BLENDER_GUI_PROBE}`, "python/smoke"],
  )
  const policy = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.BLENDER]
  assert.deepEqual(policy.hardware.profiles, ["pc-nvidia-vulkan", "m1-metal"])
  assert.equal(policy.hardware.glChecks.length, 4)
  assert.equal(policy.hardware.suites.length, 3)
})
