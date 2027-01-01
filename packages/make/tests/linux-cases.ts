import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"

export const make = (...args: string[]): LinuxCommand => ({ argv: ["make", ...args] })

/** `%.s0` is made from `%.s1`, and so on for 20 rules. */
const chain = Array.from({ length: 20 }, (_, index) => `%.s${index}: %.s${index + 1} ; @:\n`)

const targets = Array.from({ length: 4096 }, (_, index) => `unit-${index}`)

export const cases: readonly LinuxCase[] = [
  {
    name: "expand functions, command-line variables and a directory wildcard",
    files: {
      Makefile: `objects := $(patsubst src/%.c,%.o,$(wildcard src/*.c))
all:
\t$(info $(MAKE_VERSION) $(origin CC) $(CC): $(objects))
\t$(file >list,$(foreach f,$(objects),$(basename $(f))))
`,
      "src/b.c": "",
      "src/a.c": "",
      "src/ignored.h": "",
    },
    run: [make("CC=clang")],
  },
  {
    name: "dry run a pattern rule in a subdirectory, leaving the files untouched",
    files: {
      "project/Makefile": "all: a.out b.out\n%.out: %.in\n\t@tool -i $< -o $@\n",
      "project/a.in": new Uint8Array([0, 255, 1]),
      "project/b.in": { text: "input", mode: 0o444 },
    },
    run: [make("-C", "project", "-n")],
  },
  {
    name: "question, touch and compare timestamps with an executable prerequisite",
    files: {
      Makefile: "result: tool\n\t./tool > $@\n",
      tool: { text: "#!/bin/sh\necho built\n", mode: 0o755 },
    },
    run: [make("-q"), make("-t"), make("-q"), make("-W", "tool", "-q")],
  },
  {
    name: "read a makefile on stdin and include a second one",
    files: { "vars.mk": "value := included\n" },
    run: [{ ...make("-f", "-"), stdin: "include vars.mk\nall: ; $(info $(value))\n" }],
  },
  {
    name: "expand a large prerequisite list and deduplicate automatic variables",
    files: { Makefile: `all: ${targets.join(" ")} unit-0\n\t$(file >ordered,$^)\nunit-%: ;\n` },
    run: [make("-r")],
  },
  {
    name: "a variable of 10,000 bytes and a chain of 20 pattern rules",
    files: {
      Makefile: "all: ; $(info $(words $(VAR)))\n",
      "chain.mk": `all: f.s0\n${chain.join("")}$(info ready)\n`,
      "f.s20": "",
    },
    run: [make(`VAR=${"x".repeat(10_000)}`), make("-r", "-f", "chain.mk")],
  },
  {
    name: "reject an invalid recipe",
    files: { Makefile: "all:\n  echo missing tab\n" },
    run: [make()],
  },
  {
    name: "diagnose a missing prerequisite",
    files: { Makefile: "out: missing\n" },
    run: [make("out")],
  },
  {
    name: "detect a cycle and drop its back edge",
    files: { Makefile: "a: b\nb: a\n" },
    run: [make()],
  },
  {
    name: "a recursive variable stops expansion",
    files: { Makefile: "A = $(B)\nB = $(A)\nall: ; $(info $(A))\n" },
    run: [make()],
  },
  {
    name: "reject a write to a read-only target",
    files: { Makefile: "all: ; $(file >locked,changed)\n", locked: { text: "old", mode: 0o444 } },
    run: [make()],
  },
]
