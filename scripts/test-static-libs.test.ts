import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  STATIC_LIBRARY_GROUP,
  STATIC_LIBRARY_GROUPS,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts";
import {
  LIBRARY_TEST_PART,
  loadLibraryTests,
} from "../packages/static-libs/tests/library-tests.ts";
import { singleBunTestFile } from "./run-gate/run-gate.ts";
import { SEPARATE_LIBRARY_TESTS } from "./separate-library-tests.ts";
import { selectedGates } from "./test-static-libs.ts";

const { library: SEPARATE_LIBRARY, group: SEPARATE_GROUP, parts: PARTS } = SEPARATE_LIBRARY_TESTS;

/** The gates of every CI job that tests libraries of a group. */
async function gatesInCi(group: StaticLibraryGroup) {
  const gates = await selectedGates([group, "--without", SEPARATE_LIBRARY]);
  if (group !== SEPARATE_GROUP) return gates;
  const separate = PARTS.map((part) => selectedGates([SEPARATE_LIBRARY, String(part)]));
  return gates.concat((await Promise.all(separate)).flat());
}

function selection(gates: Awaited<ReturnType<typeof selectedGates>>) {
  return gates.map(({ env }) => [env?.STATIC_LIBS_ONLY, env?.[LIBRARY_TEST_PART]]);
}

function expectedParts(library: string, count: number) {
  if (count === 1) return [[library, undefined]];
  return Array.from({ length: count }, (_, index) => [library, String(index + 1)]);
}

describe("static library gates", () => {
  for (const group of Object.values(STATIC_LIBRARY_GROUP)) {
    test(`${group} runs every part of each library once, in gates the Bun crash retry covers`, async () => {
      const gates = await selectedGates([group]);
      const libraries = STATIC_LIBRARY_GROUPS[group];
      const parts = await Promise.all(libraries.map(loadLibraryTests));
      expect(selection(gates)).toEqual(
        libraries.flatMap((library, index) => expectedParts(library, parts[index]?.length ?? 0)),
      );
      for (const gate of gates) {
        const file = singleBunTestFile(gate);
        expect(file).toBeDefined();
        expect(existsSync(join(gate.cwd, file ?? ""))).toBe(true);
        expect(gate.hangCapMs).toBeGreaterThan(0);
      }
    });

    test(`the CI jobs of ${group} together run what the group's own command runs`, async () => {
      const inCi = selection(await gatesInCi(group)).map(String);
      expect(inCi.toSorted()).toEqual(
        selection(await selectedGates([group]))
          .map(String)
          .toSorted(),
      );
    });
  }

  test("CI leaves out of the group what has jobs of its own", () => {
    const ci = readFileSync(resolve(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
    expect(ci).toContain(`test-static-libs.ts "$GROUP" --without ${SEPARATE_LIBRARY} `);
    expect(ci).toContain(`test-static-libs.ts ${SEPARATE_LIBRARY} "$PART"`);
  });

  test("refuses a selection it doesn't know", async () => {
    const unknown = [[], ["nothing"], [SEPARATE_GROUP, "1"], [SEPARATE_GROUP, "--without"]];
    const wrong = unknown.concat([
      [SEPARATE_GROUP, "--without", "nothing"],
      [SEPARATE_LIBRARY],
      [SEPARATE_LIBRARY, String(PARTS.length + 1)],
    ]);
    for (const argv of wrong) await expect(selectedGates(argv)).rejects.toThrow();
  });
});
