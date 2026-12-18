# Awk license files

`../LICENSE` is the exact license text shipped by the pinned The One True Awk source archive at revision `5739fd79bcfc75ba7526773d0cf634521f8aca3c`. The archive and license hashes are recorded in `../sources.lock.json`.

`plan9port-rune-LICENSE.txt` is the notice at the top of `src/lib9/utf/rune.c` in [Plan 9 from User Space](https://github.com/9fans/plan9port), at the revision `../sources.lock.json` names. `runetochar` in `run.c` is that file's function, with its comments. The awk archive names only "rune.c in the Plan 9 distribution", but [Plan 9's own `rune.c`](https://github.com/plan9foundation/plan9/blob/ed1a9c21e3297d7497a48053d33683375c75fbb4/sys/src/libc/port/rune.c) does the same work with loops and other comments, and the notice asks to be included in every copy.
