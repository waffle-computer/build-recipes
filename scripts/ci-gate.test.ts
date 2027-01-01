import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { YAML } from "bun";
import { describe, expect, setDefaultTimeout, test } from "bun:test";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const JOB_RESULT = {
  success: "success",
  failure: "failure",
  cancelled: "cancelled",
  skipped: "skipped",
} as const;
type JobResult = (typeof JOB_RESULT)[keyof typeof JOB_RESULT];

const PLAN = "plan";
const BLENDER = "blender";
const BLENDER_SWITCH = "BLENDER_IS_OUT";
const JOB_RESULT_VALUE = /^\$\{\{ needs\.([\w-]+)\.result \}\}$/;

interface GateStep {
  readonly env: Readonly<Record<string, string>>;
  readonly run: string;
}

const workflow = YAML.parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
) as { readonly jobs: { readonly gate: { readonly needs: string[]; readonly steps: GateStep[] } } };
const { needs, steps } = workflow.jobs.gate;
const [step] = steps;
if (!step) throw new Error("The gate has no step");
const { env, run } = step;

/** The gate's variable for each job's result. */
const resultVariables = new Map(
  Object.entries(env).flatMap(([variable, value]) => {
    const job = JOB_RESULT_VALUE.exec(value)?.[1];
    return job === undefined ? [] : [[job, variable] as const];
  }),
);
const planned = needs.filter((job) => job !== PLAN && job !== BLENDER);

interface GateCase {
  readonly blenderIsOut?: boolean;
  /** Whether the plan asks for the jobs. */
  readonly asked?: boolean;
  readonly results?: Readonly<Record<string, JobResult>>;
}

/** Runs the gate's own script. Jobs that `results` doesn't name end the way the plan wants. */
function runGate({ blenderIsOut = true, asked = true, results = {} }: GateCase) {
  const usual = (job: string): JobResult => {
    if (job === PLAN) return JOB_RESULT.success;
    if (!asked || (job === BLENDER && blenderIsOut)) return JOB_RESULT.skipped;
    return JOB_RESULT.success;
  };
  const flags = Object.keys(env).map((variable) => [variable, String(asked)] as const);
  const ends = needs.map(
    (job) => [resultVariables.get(job) ?? "", results[job] ?? usual(job)] as const,
  );
  const { status, stdout, stderr } = spawnSync("bash", ["-c", run], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      ...Object.fromEntries(flags),
      ...Object.fromEntries(ends),
      [BLENDER_SWITCH]: String(blenderIsOut),
    },
  });
  return { status, stdout, stderr };
}

describe("the CI gate", () => {
  test("reads the result of every job", () => {
    const read = Array.from(resultVariables.keys());
    read.sort();
    expect(read).toEqual(needs.toSorted());
    expect(planned.length).toBeGreaterThan(0);
  });

  test("passes without Blender, and says so", () => {
    const gate = runGate({});
    expect(gate.stderr).toBe("");
    expect(gate.status).toBe(0);
    expect(gate.stdout).toContain("Blender is out of this gate");
  });

  test("passes when the plan asks for nothing", () => {
    expect(runGate({ asked: false }).status).toBe(0);
  });

  test.each(planned)("fails when %s was planned and didn't succeed", (job) => {
    for (const result of [JOB_RESULT.skipped, JOB_RESULT.failure, JOB_RESULT.cancelled]) {
      const gate = runGate({ results: { [job]: result } });
      expect([gate.status, gate.stderr]).toEqual([1, `${job} did not succeed: ${result}\n`]);
    }
  });

  test("fails when the plan didn't succeed", () => {
    expect(runGate({ results: { [PLAN]: JOB_RESULT.skipped } }).status).toBe(1);
  });

  test("doesn't accept a Blender job that ran while it is out", () => {
    expect(runGate({ results: { [BLENDER]: JOB_RESULT.failure } }).status).toBe(1);
  });

  test("needs Blender again once it is back", () => {
    expect(runGate({ blenderIsOut: false }).status).toBe(0);
    const skipped = runGate({ blenderIsOut: false, results: { [BLENDER]: JOB_RESULT.skipped } });
    expect([skipped.status, skipped.stderr]).toEqual([1, "blender did not succeed: skipped\n"]);
  });
});
