# less

The unmodified [less 710](https://www.greenwoodsoftware.com/less/) pager installs at `/usr/bin/less` and `/bin/less`. It links the same ncurses 6.6 terminfo library and fallback entries as [clear](../coreutils/docs/clear.md). With output redirected it copies the input bytes.

Use `less -RNS log` for color, line numbers and clipped lines. Search with `/` or `?`, jump to the end with `G`, follow changes with `F` and return to the prompt with Ctrl-C. Set `GIT_PAGER=less` to page Git output. Shell escapes and `LESSOPEN` require a shell at `/bin/sh`.

The recipe builds only the pager and uses libc's POSIX regex engine. For the native comparison, run `bun run --cwd packages/less build:native` and use `packages/less/.build/native/less` with `scripts/record-linux-cases.ts`. The package uses the GPL option in the upstream README.
