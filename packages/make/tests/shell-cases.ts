import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"
import { make } from "./linux-cases.ts"

const parallel = `all: a b c d
a b c d:
\t@printf '%s\\n' '$@' > $@
`

export const cases: readonly LinuxCase[] = [
  {
    name: "run the shell function, fold newlines and keep its exit status",
    files: {
      Makefile: `names := $(shell printf 'one\\ntwo\\n'; exit 7)
status := $(.SHELLSTATUS)
all:
\t@printf '%s:%s\\n' '$(names)' '$(status)' > report
`,
    },
    run: [make()],
  },
  {
    name: "remake an include and restart with the new variable",
    files: {
      Makefile: `include flags.mk
all:
\t@printf '%s:%s\\n' '$(MAKE_RESTARTS)' '$(FLAGS)';
flags.mk:
\t@printf 'FLAGS = -O2\\n' > $@
`,
    },
    run: [make(), make()],
  },
  {
    name: "rebuild stale outputs with a pattern rule and skip the second build",
    files: {
      "dir with spaces/Makefile": `all: red.out blue.out
%.out: %.in
\t@read value < '$<'; printf '%s:%s\\n' '$*' "$$value" > '$@'
\t@echo '$@';
`,
      "dir with spaces/red.in": "abc\n",
      "dir with spaces/blue.in": "def\n",
      "dir with spaces/blue.out": "fresh\n",
    },
    run: [make("-C", "dir with spaces"), make("-C", "dir with spaces")],
  },
  {
    name: "build independent targets with a bounded jobserver",
    files: { Makefile: parallel },
    run: [make("-j2")],
  },
  {
    name: "build independent targets without a job limit",
    files: { Makefile: parallel },
    run: [make("-j")],
  },
  {
    name: "continue independent work after a failed recipe",
    files: { Makefile: "all: bad good\nbad:\n\t@exit 3\ngood:\n\t@echo kept > $@\n" },
    run: [make("-k")],
  },
  {
    name: "remove the partial target on error and stop",
    files: {
      Makefile:
        ".DELETE_ON_ERROR:\nall: bad next\nbad:\n\t@echo partial > $@; exit 9\nnext:\n\t@echo unexpected\n",
    },
    run: [make()],
  },
  {
    name: "write binary output to a name with spaces",
    files: { Makefile: "out\\ file:\n\t@printf '\\000\\377end' > '$@'\n" },
    run: [make("out file")],
  },
]
