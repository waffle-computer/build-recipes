import { YAML } from "bun";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scripts as packageScripts } from "../packages/blender/package.json";

const OBJECTS_FOLDER = ".waffle-cache/blender-ccache";

type Step = {
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly with?: { readonly path?: string };
};

function readWorkflow(name: string): unknown {
  const file = resolve(import.meta.dirname, "../.github/workflows", name);
  return YAML.parse(readFileSync(file, "utf8"));
}

const workflow = readWorkflow("blender.yml") as {
  readonly name: string;
  readonly on: { readonly workflow_call: unknown };
  readonly env: { readonly TEST_SCRIPT: string };
  readonly jobs: { readonly blender: { readonly steps: readonly Step[] } };
};
const steps = workflow.jobs.blender.steps;

test("blender.yml alone decides what its job runs", () => {
  // ci.yml doesn't start the Blender job when it changes, so nothing in it may change the job.
  const ci = readWorkflow("ci.yml") as {
    readonly name: string;
    readonly jobs: { readonly blender: { readonly uses: string } };
  };
  const jobKeys = Object.keys(ci.jobs.blender);
  jobKeys.sort();
  expect(jobKeys).toEqual(["if", "name", "needs", "uses"]);
  expect(ci.jobs.blender.uses).toBe("./.github/workflows/blender.yml");
  // blender.yml tells a call by the caller's name, and GitHub compares strings without case.
  expect(ci.name.toLowerCase()).not.toBe(workflow.name.toLowerCase());
  expect(workflow.on.workflow_call).toBeNull();

  const choice = /^\$\{\{ github\.workflow == '(.+)' && '(.+)' \|\| '(.+)' \}\}$/;
  const [, ownName, ownScript = "", calledScript = ""] =
    choice.exec(workflow.env.TEST_SCRIPT) ?? [];
  expect(ownName).toBe(workflow.name);
  expect([ownScript, calledScript]).toEqual(["test:upstream", "test:core"]);
  expect(Object.keys(packageScripts)).toEqual(expect.arrayContaining([ownScript, calledScript]));
});

test("only main saves Blender's compiled objects, before a test can fail", () => {
  const cached = steps.filter((step) => step.with?.path === OBJECTS_FOLDER);
  const restores = cached.filter((step) => step.uses?.startsWith("actions/cache/restore@"));
  const saves = cached.filter((step) => !restores.includes(step));
  expect(restores).toHaveLength(1);
  expect(restores[0]?.if).toBeUndefined();
  expect(saves).toHaveLength(1);
  expect(saves[0]?.uses).toStartWith("actions/cache/save@");
  expect(saves[0]?.if).toContain("github.ref == 'refs/heads/main'");

  const build = steps.findIndex((step) => step.run?.includes("cli.ts install"));
  const evict = steps.findIndex((step) => step.run?.includes("--evict-older-than"));
  const save = steps.findIndex((step) => saves.includes(step));
  const firstTest = steps.findIndex((step) => step.run?.includes("test:limits"));
  expect(build).toBeGreaterThan(-1);
  expect(evict).toBeGreaterThan(build);
  expect(save).toBeGreaterThan(evict);
  expect(firstTest).toBeGreaterThan(save);
});
