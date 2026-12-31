# less

The unmodified [less 710](https://www.greenwoodsoftware.com/less/) pager installs at `/usr/bin/less` and `/bin/less`, with its helper `/usr/libexec/lessecho`. It links the same ncurses 6.6 terminfo library and fallback entries as [clear](../coreutils/docs/clear.md). With output redirected it copies the input bytes.

Use `less -RNS log` for color, line numbers and clipped lines. Search with `/` or `?`, jump to the end with `G`, follow changes with `F` and return to the prompt with Ctrl-C. Git pages its output with `less` by default.

At a prompt, `:e *.log` opens files by pattern and Tab completes a name. The pager has the shell run `lessecho` for each name typed there. These names, shell escapes and `LESSOPEN` require a shell at `/bin/sh`.

The package leaves out upstream's manual pages and the script `/usr/libexec/less-osc8-open`. Without it, `^O^O` can't open an OSC 8 link unless `LESS_OSC8_OPEN_ANY`, or `LESS_OSC8_OPEN_` with the link's scheme, names a command of yours. There is no `lesskey` program: upstream removed it, and `less` reads lesskey files itself.

The recipe uses libc's POSIX regex engine. For the native comparison, run `bun run --cwd packages/less build:native` and use `packages/less/.build/native/less` with `scripts/record-linux-cases.ts`. The package uses the GPL option in the upstream README.
