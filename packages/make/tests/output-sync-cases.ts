import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"
import { make } from "./linux-cases.ts"

const waitFor = "waitFor = while ! [ -e $(1) ]; do :; done\n"

/**
 * Four recipes write in turns, so their lines mix unless make holds them back. Each line of a recipe ends only after make
 * has gone on from the same line of the target before it. That fixes the order in which make shows them.
 */
const turns = `${waitFor}take = for turn in $(1); do $(call waitFor,$(before)); \\
  echo "$@ $$turn"; echo "$@ warns $$turn" >&2; echo > $@.$$turn; done
before = $(previous).$$turn
all: a.shown b.shown c.shown d.shown
a: before = d.$$((turn - 1))
b: previous = a
c: previous = b
d: previous = c
a b c d:
\t@$(call take,1 2); $(if $(previous),$(call waitFor,$(previous).next))
\t@echo > $@.next; $(call take,3 4); $(if $(previous),$(call waitFor,$(previous).shown))
%.shown: %
\t@echo > $@
.PHONY: a b c d
`

/** The same with four submakes. All of them read a header that the top makefile generates first. */
const libraries = `all: lib0.shown lib1.shown lib2.shown lib3.shown
generated.h:
\t@echo 'generate $@'; echo '#define ANSWER 42' > $@
lib0 lib1 lib2 lib3: generated.h
\t@$(MAKE) -C $@ -f ../library.mk library=$@
%.shown: %
\t@echo > $@
.PHONY: lib0 lib1 lib2 lib3
`
const library = `${waitFor}lib0 = ../lib3.$$((turn - 1))
lib1 = ../lib0.$$turn
lib2 = ../lib1.$$turn
lib3 = ../lib2.$$turn
lib1.previous = ../lib0.shown
lib2.previous = ../lib1.shown
lib3.previous = ../lib2.shown
previous = $($(library).previous)
all: object
\t@echo '$(library) is complete';
object: ../generated.h
\t@read line < $<; echo "$(library) compiles with $$line"; \\
  for turn in 1 2 3; do $(call waitFor,$($(library))); \\
  echo "$(library) $$turn"; echo > ../$(library).$$turn; done; \\
  $(if $(previous),$(call waitFor,$(previous)))
`
const recursive = {
  Makefile: libraries,
  "library.mk": library,
  "lib3.0": "",
  "lib0/source.c": "",
  "lib1/source.c": "",
  "lib2/source.c": "",
  "lib3/source.c": "",
}

export const cases: readonly LinuxCase[] = [
  {
    name: "four parallel recipes mix their lines without --output-sync",
    files: { Makefile: turns, "d.0": "" },
    run: [make("-j4", "-Onone")],
  },
  {
    name: "-O keeps the output of four parallel targets together",
    files: { Makefile: turns, "d.0": "" },
    run: [make("-j4", "-O")],
  },
  {
    name: "-Oline keeps the output of each recipe line together",
    files: { Makefile: turns, "d.0": "" },
    run: [make("-j4", "-Oline")],
  },
  {
    name: "-Otarget shares its lock with four submakes after a generated header",
    files: recursive,
    run: [make("-j4", "-Otarget")],
  },
  {
    name: "-Orecurse keeps the output of each submake together",
    files: recursive,
    run: [make("-j4", "-Orecurse")],
  },
]
