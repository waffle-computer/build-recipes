/** Shell commands for `record-linux-cases.test.ts`, in a file that the recorder can load. */
import type { Fixture, LinuxCase } from "../tools/acceptance/linux-cases.ts"

export const NOT_UTF8 = new Uint8Array([0x6e, 0xff])
export const LONG_OUTPUT_BYTES = 4001
export const FUTURE_SECONDS = 1_893_456_000

export const STDIN = "a program reads its input"
export const FIFO = "a FIFO without a writer"
export const HARD_LINKS = "two names of a file that its owner may not read"
export const TIMES = "times in the future, and the time of the run"
export const NAMES = "names that are no ordinary text"
export const FOLDERS = "folders with rights of their own"
export const FIXTURE_TIMES = "the times of what a case starts with"
export const LONG = "a long output"
export const NAMED = "a shell that starts a named program"

const shell = (
  name: string,
  script: string,
  files?: readonly (readonly [string | Uint8Array, Fixture])[],
): LinuxCase => ({ name, files, run: [{ argv: ["sh", "-c", script], stdin: "first" }] })

export const cases: readonly LinuxCase[] = [
  shell(STDIN, "cat"),
  shell(FIFO, "mkfifo pipe"),
  shell(HARD_LINKS, "printf data > a; ln a b; chmod 200 a"),
  shell(
    TIMES,
    `touch new; touch -d @${FUTURE_SECONDS}.75 later; ln -s absent pointer; touch -h -d @${FUTURE_SECONDS} pointer`,
  ),
  shell(NAMES, "printf data > __proto__", [
    ["\u{feff}note", "marked"],
    [NOT_UTF8, "bytes"],
    ["link", { link: NOT_UTF8 }],
  ]),
  shell(FOLDERS, "mkdir -m 700 private; mkdir -m 0 closed"),
  shell(FIXTURE_TIMES, "stat -c '%n %Y' . d d/sub d/sub/file link", [
    ["d/sub/file", ""],
    ["link", { link: "absent" }],
  ]),
  shell(LONG, `head -c ${LONG_OUTPUT_BYTES} /dev/zero | tr '\\0' x`),
  shell(NAMED, "named-shell -c 'printf found'"),
]
