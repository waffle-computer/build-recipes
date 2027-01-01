import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

const base = "first\ncommon\nlast\n"
const mine = "mine\ncommon\nlast\n"
const other = "first\ncommon\nother\n"
const conflict = "their first\ncommon\nother\n"
const modes = ["-m", "-e", "-A", "-E", "-3", "-x", "-X"]

export const sideBySide: readonly LinuxCase[] = [
  {
    name: "sdiff runs diff directly with side-by-side options",
    files: { mine, other },
    run: [
      { argv: ["sdiff", "-s", "mine", "other"] },
      { argv: ["sdiff", "-l", "-w", "35", "mine", "other"] },
      { argv: ["sdiff", "-w", "25", "mine", "mine"] },
      { argv: ["sdiff", "mine", "other"], env: { PATH: "." } },
    ],
  },
]

/** A name that isn't valid UTF-8 can't be an argument here, so the shell finds it. */
const oddName = Uint8Array.of(...new TextEncoder().encode("mine"), 0xff)
const sh = (script: string): LinuxCommand => ({ argv: ["sh", "-c", script] })
export const oddNames: readonly LinuxCase[] = [
  {
    name: "a file name that is not valid UTF-8",
    files: [
      [oddName, mine],
      ["base", base],
      ["conflict", conflict],
    ],
    run: [
      sh("diff3 -m mine* base conflict"),
      sh("diff3 -A mine* base conflict"),
      sh("sdiff -w 35 mine* conflict"),
      sh("printf 'r\\nl\\n' | sdiff -w 35 -o out mine* conflict"),
      sh("diff3 mine* absent* base"),
    ],
  },
]

export const merges: readonly LinuxCase[] = [
  {
    name: "three-way comparisons, clean merge and ed scripts",
    files: { mine, base, other },
    run: [
      { argv: ["diff3", "mine", "base", "other"] },
      { argv: ["diff3", "mine", "mine", "mine"] },
      ...modes.map((mode): LinuxCommand => ({ argv: ["diff3", mode, "mine", "base", "other"] })),
    ],
  },
  {
    name: "conflict markers, labels, ed scripts and conflicting exit status",
    files: { mine, base, conflict },
    run: modes
      .map((mode): LinuxCommand => ({ argv: ["diff3", mode, "mine", "base", "conflict"] }))
      .concat([
        {
          argv: [
            "diff3",
            "-m",
            "-L",
            "ours",
            "-L",
            "base",
            "-L",
            "theirs",
            "mine",
            "base",
            "conflict",
          ],
        },
      ]),
  },
  {
    name: "stdin as each of the three files and a quoted path",
    files: { mine, base, "other's file": other },
    run: [
      { argv: ["diff3", "-m", "mine", "-", "other's file"], stdin: base },
      { argv: ["diff3", "-m", "mine", "base", "-"], stdin: other },
      { argv: ["diff3", "-", "base", "other's file"], stdin: mine },
    ],
  },
  {
    name: "no diff on the search path",
    files: { mine, base, other },
    run: [
      { argv: ["diff3", "mine", "base", "other"], env: { PATH: "." } },
      { argv: ["sdiff", "-o", "out", "mine", "other"], env: { PATH: "." } },
    ],
  },
]
