import { merges, oddNames, sideBySide } from "./merge-cases.ts"
import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

const pair = { a: "old\n", b: "new\n" }
const several = Array.from({ length: 48 }, (_, i) => `file ${i}`)
const names = ["A", "Z", "a", "z", "Å", "ä", "é", "Ω"]
const deepFolder = "d/".repeat(120)
const nestedGroups = `${"\\(".repeat(1000)}old${"\\)".repeat(1000)}`
const compare = (...args: string[]): LinuxCommand => ({ argv: ["cmp", ...args] })

export const comparisonCases: readonly LinuxCase[] = [
  {
    name: "context and unified dates in zones east and west of UTC",
    files: pair,
    run: ["UTC0", "EST5EDT,M3.2.0,M11.1.0", "IST-5:30"].flatMap((TZ) =>
      ["-u", "-c"].map((option): LinuxCommand => ({
        argv: ["diff", option, "a", "b"],
        env: { TZ },
      })),
    ),
  },
  {
    name: "automatic color on a pipe and forced color",
    files: pair,
    run: [
      { argv: ["diff", "--color=always", "a", "b"] },
      { argv: ["diff", "--color=auto", "a", "b"] },
    ],
  },
  {
    name: "sort directory entries including an invalid byte",
    files: names
      .map((name): [string | Uint8Array, string] => [`left/${name}`, "x\n"])
      .concat([
        [new Uint8Array([...new TextEncoder().encode("left/"), 0xff]), "y\n"],
        ["right/z", "x\n"],
      ]),
    run: ["C", "C.UTF-8"].map((LC_ALL) => ({
      argv: ["diff", "-r", "left", "right"],
      env: { LC_ALL },
    })),
  },
  {
    name: "case insensitive recursive comparison",
    files: { "left/A/Z": "old\n", "right/a/z": "new\n", "left/F": "same", "right/f": "same" },
    run: [{ argv: ["diff", "-r", "--ignore-file-name-case", "left", "right"] }],
  },
  {
    name: "a file 120 folders deep",
    files: { [`left/${deepFolder}file`]: "old\n", [`right/${deepFolder}file`]: "new\n" },
    run: [{ argv: ["diff", "-r", "left", "right"] }, { argv: ["diff", "-rq", "left", "right"] }],
  },
  {
    name: "ignored lines by a pattern of nested groups",
    files: { a: "old\nsame\n", b: "same\n", c: "other\nsame\n" },
    run: [
      { argv: ["diff", "-I", nestedGroups, "a", "b"] },
      { argv: ["diff", "-I", nestedGroups, "a", "c"] },
      { argv: ["sdiff", "-I", nestedGroups, "a", "b"] },
    ],
  },
  {
    name: "one file against many",
    files: {
      ...pair,
      ...Object.fromEntries(several.map((name, i) => [name, i % 2 ? pair.a : pair.b])),
    },
    run: [{ argv: ["diff", "--from-file=a", ...several] }],
  },
  {
    name: "binary differences, skips, limits and stdin",
    files: { a: Uint8Array.of(0, 10, 255, 2, 3), b: Uint8Array.of(0, 10, 128, 2) },
    run: [
      compare("a", "b"),
      compare("-b", "a", "b"),
      compare("-l", "a", "b"),
      compare("-bl", "a", "b"),
      compare("-s", "a", "b"),
      compare("--quiet", "a", "a"),
      compare("-n", "2", "a", "b"),
      compare("-i", "1:2", "a", "b"),
      compare("a", "b", "3", "3"),
      compare("-sl", "a", "b"),
      compare("a", "missing"),
      compare("-s", "missing", "b"),
      { argv: ["cmp", "a"], stdin: Uint8Array.of(0, 10, 255, 2, 3) },
      { argv: ["cmp", "-", "b"], stdin: "line\n" },
    ],
  },
]

export const pagerCases: readonly LinuxCase[] = [0, 3].map((status) => ({
  name: `paginate one file and a directory with pr exiting ${status}`,
  files: {
    ...pair,
    "left/a": pair.a,
    "right/a": pair.b,
    "left/second file": "1\n",
    "right/second file": "2\n",
    pr: {
      mode: 0o755,
      text: `#!/bin/sh
printf '%s %s\\n' "$1" "$2"
while IFS= read -r line; do printf '%s\\n' "$line"; done
exit ${status}
`,
    },
  },
  run: [
    { argv: ["diff", "-l", "a", "b"], env: { PATH: "." } },
    { argv: ["diff", "-l", "-r", "left", "right"], env: { PATH: "." } },
  ],
}))

export const direct = comparisonCases.concat(sideBySide, merges)
export const shell = pagerCases.concat(oddNames)
export const cases = direct.concat(shell)
