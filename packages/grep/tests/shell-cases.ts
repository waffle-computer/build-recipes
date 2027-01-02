import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

const shell = (script: string): LinuxCommand => ({ argv: ["dash", "-c", script] })
const files = { h: "hit\nmiss\nhit\n", blob: "a\0hit\n", "dir/file": "hit\n" }
const searches = [
  "-c hit h",
  "-c absent h",
  "-l hit h",
  "-L absent h",
  "hit h",
  // These two print nothing, so nothing can fail.
  "-l absent h",
  "-q hit h",
]

export const cases: readonly LinuxCase[] = [
  {
    name: "a full device is an error for counts, file names and lines",
    files,
    run: searches.map((search) => shell(`grep ${search} >/dev/full`)),
  },
  {
    name: "a closed output is an error for counts, file names and lines",
    files,
    run: searches.map((search) => shell(`grep ${search} >&-`)),
  },
  {
    name: "lines and messages that share one output keep their order",
    files,
    run: [
      shell("grep -n hit h missing h 2>&1"),
      shell("grep -c hit h missing h 2>&1"),
      shell("grep -l hit h dir h 2>&1"),
      shell("grep -L absent missing h blob 2>&1"),
      shell("grep hit h blob h 2>&1"),
      shell("grep -c hit h missing >out 2>&1"),
      shell("{ echo before; grep -c hit h missing; echo after; } 2>&1"),
    ],
  },
]
