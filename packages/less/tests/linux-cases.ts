import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"

const bytes = Uint8Array.from({ length: 256 }, (_, index) => index)
const colored = "\x1b[31mred\x1b[0m\r\n\tfirst\b!\n\n\nlast"
const odd = "-part α ' [2]"

export const cases: readonly LinuxCase[] = [
  { name: "empty pipe", run: [{ argv: ["less"], stdin: "" }] },
  { name: "all byte values", run: [{ argv: ["less"], stdin: bytes }] },
  {
    name: "display flags leave redirected output untouched",
    run: [
      { argv: ["less", "-RNSFX"], stdin: colored },
      { argv: ["less"], env: { LESS: "-NRS" }, stdin: colored },
    ],
  },
  {
    name: "large pipe without final newline",
    run: [{ argv: ["less", "-"], stdin: "line\n".repeat(50000) + "tail" }],
  },
  {
    name: "long lines in a read-only file",
    files: { log: { text: "x".repeat(131072) + "\nend", mode: 0o444 } },
    run: [{ argv: ["less", "-S", "log"] }],
  },
  {
    name: "multiple inputs, a symlink and an odd name",
    files: { [odd]: "first", bin: bytes, pointer: { link: "bin" } },
    run: [{ argv: ["less", "--", odd, "-", "pointer"], stdin: "middle" }],
  },
  { name: "missing path", run: [{ argv: ["less", "absent"] }] },
  { name: "a directory", files: { "dir/a": "inside" }, run: [{ argv: ["less", "dir"] }] },
  {
    name: "unreadable file",
    files: { secret: { text: "hidden", mode: 0 } },
    run: [{ argv: ["less", "secret"] }],
  },
  { name: "bad option", run: [{ argv: ["less", "--no-such-option"] }] },
]
