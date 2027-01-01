import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { affectsBlenderChecks, affectsBlenderJob, SHARED_TABLES } from "./blender-inputs.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const BLENDER_WORKFLOW = ".github/workflows/blender.yml";
const BLENDER_PACKAGE = "packages/blender";

function read(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

function matches(text: string, pattern: RegExp): readonly string[] {
  return Array.from(text.matchAll(pattern), ([, first = ""]) => first);
}

function packageScriptFiles(script: string): readonly string[] {
  const { scripts } = JSON.parse(read(`${BLENDER_PACKAGE}/package.json`)) as {
    readonly scripts: Readonly<Record<string, string>>;
  };
  return matches(scripts[script] ?? "", /\.\/(\S+\.ts)/g).map(
    (file) => `${BLENDER_PACKAGE}/${file}`,
  );
}

/** The workflow, the actions it uses, and every script that either of them starts. */
function jobFiles(): readonly string[] {
  const workflow = read(BLENDER_WORKFLOW);
  const actions = matches(workflow, /uses: \.\/(\.github\/actions\/\S+)/g).map(
    (action) => `${action}/action.yml`,
  );
  const started = [workflow]
    .concat(actions.map(read))
    .flatMap((text) => matches(text, /\b((?:packages|scripts|tools)\/\S+\.(?:ts|sh))\b/g));
  const tests = matches(workflow, /\b(test:[a-z]+)\b/g).flatMap(packageScriptFiles);
  return [BLENDER_WORKFLOW].concat(actions, started, tests);
}

/** Repository files that a script imports, or names in a string next to its own path. */
function referencedFiles(path: string): readonly string[] {
  if (!path.endsWith(".ts")) return [];
  const source = read(path);
  const imports = new Bun.Transpiler({ loader: "ts" })
    .scanImports(source)
    .map((entry) => entry.path);
  const named = matches(source, /"((?:\.{1,2}\/)*[\w-][\w./-]*\.(?:ts|sh))"/g);
  return imports
    .filter((entry) => entry.startsWith("."))
    .concat(named)
    .map((entry) => join(REPO_ROOT, dirname(path), entry))
    .filter((file) => existsSync(file) && statSync(file).isFile())
    .map((file) => relative(REPO_ROOT, file));
}

function closure(entries: readonly string[]): readonly string[] {
  const seen = new Set(entries);
  // A Set also visits what is added while it is walked.
  for (const path of seen) for (const file of referencedFiles(path)) seen.add(file);
  return Array.from(seen);
}

describe("what builds Blender again", () => {
  test("every file the Blender job runs does, except the tables all programs share", () => {
    const files = closure(jobFiles());
    expect(files).toContain("packages/blender/scripts/cli.ts");
    expect(files).toContain("packages/blender/tests/background/upstream.test.ts");
    expect(files).toContain("packages/python/scripts/libpython.ts");
    expect(files).toContain("tools/process-group-supervisor.ts");
    expect(files.filter((file) => !affectsBlenderJob(file)).toSorted()).toEqual(
      SHARED_TABLES.toSorted(),
    );
  });

  test("every file the package's unit tests read runs the checks", () => {
    const files = closure(packageScriptFiles("test:unit"));
    expect(files).toContain("tools/offline/build-paths-fixture.ts");
    expect(files.filter((file) => !affectsBlenderChecks(file))).toEqual([]);
  });

  test("sources, patches and pins of Blender and of what it links do", () => {
    const inputs = [
      "packages/blender/sources.lock.json",
      "packages/blender/patches/wasi/0001-platform-configuration.patch",
      "packages/blender/scripts/options.ts",
      "packages/blender/tests/background/expected-failures.ts",
      "packages/epoxy-wink/sources.lock.json",
      "packages/python/patches/0001-wasi.patch",
      "packages/static-libs/libraries/openexr/recipe.ts",
      "packages/static-libs/sources.lock.json",
      "packages/webgpu-sdk/include/webgpu.h",
      "packages/wink/sources.lock.json",
      "tools/linked-imports/blender.ts",
      "tools/notices/blender.ts",
      "tools/static-libraries.ts",
      "package.json",
      "bun.lock",
      "waffle-sdk.lock.json",
      ".github/workflows/blender.yml",
      ".github/actions/program-optimizer/action.yml",
    ];
    for (const path of inputs) {
      expect([path, affectsBlenderJob(path)]).toEqual([path, true]);
      expect([path, affectsBlenderChecks(path)]).toEqual([path, true]);
    }
  });

  test("a new known scene failure does not", () => {
    const changed = [
      "packages/blender/tests/scenes/README.md",
      "scripts/ci-plan.test.ts",
      "scripts/ci-plan.ts",
      "scripts/hardware-qualification-receipt.ts",
      "scripts/known-scene-failure.ts",
      "scripts/program-release.ts",
      "scripts/qualification-policy.ts",
      "scripts/scene-harness.ts",
      "scripts/scene-matrix-fixture.ts",
      "scripts/scene-matrix.ts",
    ];
    expect(changed.filter(affectsBlenderJob)).toEqual([]);
  });

  test("a change to how xargs starts programs does not", () => {
    const changed = [
      ".github/workflows/ci.yml",
      "Cargo.lock",
      "Cargo.toml",
      "packages/coreutils/scripts/staged-cache-key.ts",
      "packages/findutils/vendor/uutils-xargs/src/lib.rs",
      "packages/process-consumer/src/lib.rs",
      "scripts/ci-plan.ts",
      "tools/ci-workflow.test.ts",
      "tools/guest-abi.test.ts",
      "tools/linked-imports/programs.ts",
      "tools/program-source-archive.test.ts",
      "tools/release-schema.ts",
      "tools/staged-cache/program-key.ts",
    ];
    expect(changed.filter(affectsBlenderJob)).toEqual([]);
  });

  test("the parts of the package that only the tools job checks run just the checks", () => {
    const checkOnly = [
      "packages/blender/desktop/blender.spec.ts",
      "packages/blender/scripts/desktop.ts",
      "packages/blender/tests/scenes/run-scenes.py",
      "packages/blender/tests/source.test.ts",
      "packages/blender/tests/background/outcome.test.ts",
      "packages/blender/tests/corpus/collide-pointers.test.ts",
      "tools/offline/build-paths-fixture.ts",
    ].concat(SHARED_TABLES);
    for (const path of checkOnly) {
      expect([path, affectsBlenderJob(path)]).toEqual([path, false]);
      expect([path, affectsBlenderChecks(path)]).toEqual([path, true]);
    }
  });
});
