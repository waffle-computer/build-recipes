# Blender's EEVEE scenes on Waffle

`run-scenes.py` renders one category of Blender's EEVEE tests in a browser with a hardware GPU. It
compares each frame with Blender's reference image and with the image desktop Blender rendered on the
same GPU. `check-scenes.ts` decides whether a group of output folders is one complete set of results.

## Threat model

These scripts protect against honest mistakes: a wrong or shared folder, an incomplete copy, files
left from an earlier run, a result from another build of Blender or another version of the scripts,
an interrupted run counted as finished, and a category that is missing or ran twice.

Deliberate tampering is out of scope. Anyone who can write to an output folder can also write a
matching record.

## Rules

- Each run renders one category into a new or empty folder.
- The script writes `complete.json` last, in one step. It holds the SHA-256 of every result file, the
  scripts, the list of native images, the Blender program and the built Waffle OS files, plus the
  category, GPU and browser version. A folder without it is an interrupted run.
- A browser that stops during a run also leaves an interrupted folder. List it with the results like
  any other.
- Only an interrupted category may run again, in another folder. A finished category counts as it is,
  including its failures.
- A new build of Blender or Waffle OS, another browser version or a changed script needs a full new
  set.
- Keep every folder and pass them all to the check, interrupted ones too.

The check accepts a folder if every hash in its record matches: the results against the files in the
folder, the scripts and the list against the copies next to the check. It refuses the set if

- a category of a GPU has no accepted folder, or two finished ones
- the folders come from different builds of Blender or Waffle OS, on any GPU
- the folders of one GPU come from different browser versions

It prints every folder it was given, with the reason if it was rejected. Other code can call
`checkSceneMatrix(directories)` for the same answer.

The script also checks the native images against their list before the first render and before each
comparison, because a changed image would make a wrong frame pass. It refuses an output folder inside
them.

## Running it

You need Python 3, Bun, `oiiotool` on `PATH`, and

- Blender, from `bun scripts/cli.ts install`
- the Blender source with its test files linked at `tests/files`
- the native images, one folder per category
- a built Waffle OS checkout with its dependencies. Its session must add
  `globalThis.__WAFFLE_EXTRA_RECEIPTS__` to `preparedReceipts`, which admits the Blender build. The
  tests use the Playwright version and browser of that checkout. Copy one build to every host.

```sh
python3 run-scenes.py shadow --output results/scene-shadow --native native/opengl \
  --install ../../.build/install --blender-source blender --waffle-os waffle-os
bun check-scenes.ts results/scene-*
```

The folder also gets `report.log`, `daemon.log` and `scene-logs/`, which are for reading and are not
in the record. Blender's script puts its HTML report next to the folder.

## Native images

| List                               | GPU         | Images | Backend of desktop Blender |
| ---------------------------------- | ----------- | -----: | -------------------------- |
| `native-images/nvidia-ampere.json` | RTX 3060 Ti |    498 | OpenGL                     |
| `native-images/apple-metal-3.json` | Apple M1    |    496 | Metal                      |

Each list names the Blender 5.2.6 build, the driver and the time of the desktop run, and holds the
SHA-256 of each image. The browser's GPU selects the list. Desktop Blender skips one scene on NVIDIA
and three on Metal, so those are only compared with their reference images.
