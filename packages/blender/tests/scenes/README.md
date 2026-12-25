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

- Each run renders one category into a new or empty folder. It works in
  `<folder>.unfinished-<number>`, prints that path, and renames it when the run is complete.
- The script writes `complete.json` last, in one step. A folder without it is an interrupted run.
- A browser that stops ends the run, and so does a launch of Blender that nothing waited for or that
  never reached the browser. Each leaves an interrupted folder. When Blender fails inside a healthy
  browser, that is a result.
- Blender has 480 seconds per launch. A launch that takes longer counts as failed, not as
  interrupted, and the next one starts in a fresh browser session. That session must have the same
  adapter and browser version, or the run ends.
- Only an interrupted category may run again, in another folder. A finished category counts as it is,
  including its failures.
- A new build of Blender or Waffle OS, another version of the browser or of `oiiotool`, a changed
  script or changed test files need a full new set.
- Keep every folder and pass them all to the check, unfinished ones too.
- List every interrupted folder with the reason it stopped. One without an explanation blocks
  sign-off, even if the check exits 0.

`complete.json` holds the category, the GPU, the versions of the browser and of `oiiotool`, and the
SHA-256 of

- the Blender program, the files installed with it, and the built Waffle OS files. The daemon reads
  them once when it starts, and serves and hashes that copy.
- the scripts, `test-inputs.json` and the list of native images
- every result file. The frames on disk must be the ones Blender last returned for each scene.

The check accepts a folder if every hash in its record matches: the results against the files in the
folder, the scripts and lists against the copies next to the check. It refuses the set if

- a category of a GPU has no accepted folder, or two finished ones
- a finished folder is rejected, or its record cannot be read
- the folders come from different builds of Blender or Waffle OS, or from different versions of
  `oiiotool`, on any GPU
- the folders of one GPU come from different browser versions

It prints every folder it was given, with the reason if it was rejected. `emit` in
`scripts/hardware-qualification-receipt.ts` runs the same check before it scores the folders.
`scripts/scene-matrix.ts` describes how.

## Failing pixels

`summary.json` records both comparisons of every frame: the image's SHA-256, the verdict, how many
pixels are over the threshold, and the SHA-256 of their positions, as one line `<x> <y>` per pixel,
row by row. The script repeats Blender's comparison with the reference image, using the same
`oiiotool` command on the same files. If the verdict is not the one Blender's script reported, or
the positions do not add up to the number `oiiotool` counted, the run ends without a record.

`oiiotool` fills pixels and channels that one image lacks with black. So the script first checks that
the frame can be read and has the size and channel count of the image. If not, the scene fails,
whatever Blender's script reported. `incomparable` in `summary.json` holds the reason, and no
attribution can turn such a scene into a skip.

The policy in `scripts/qualification-policy.ts` names the known failures of each GPU: two scenes on
NVIDIA's Ampere and five on Apple's M1. The receipt names each with its numbers and never counts it
as passed. The check fails if one of them passes or gets worse than the policy records.

A run in which Wink drops work, such as a draw or a dispatch, gives no receipt. The one exception is
a known failure whose policy entry has `lostWork`: the exact messages that Wink prints for that scene
on that GPU. The launch that renders the scene must then print those messages and no others, so one
loss more, one less or another reason stops the check. The other scenes of that launch are still
compared pixel by pixel. The receipt records the messages and the SHA-256 of the launch's log.

## Checking the skipped scenes before a release

A receipt can list scenes as skipped for a known limitation. `emit` checks that the attributed pixels
are the ones that failed, but it cannot see whether they look like the limitation. A person has to
look before the release:

1. Choose someone who did not write the attributions.
2. Run `validate`. It prints each skipped scene with its evidence file and the SHA-256 of that file.
   Check that you have the same files.
3. For every skipped scene, put the native image, the Waffle frame and the marked pixels side by
   side. The marked pixels must look like the depth bug that `validate` gives as the reason:
   scattered dark specks, with no missing areas or objects. If one scene looks different, do not release with that receipt.
4. Write down the result for each scene, who checked it, and the SHA-256 of the receipt file. The
   check counts only for that receipt. A new receipt needs a new check.
5. Commit that record next to the receipts, in `qualification/hardware/`. Do not put it in the
   `blender/` folder there, because the release reads every file in that folder as a receipt.

## Test files

`test-inputs.json` pins the scenes, the reference images and Blender's test script to one commit of
Blender 5.2.6. It has one SHA-256 per category, of a list with a line `<sha256>  <path>` for each
file, sorted by path. `verify_test_inputs` in `run-scenes.py` computes it before the first render and
again before it writes the record.

The script also checks the native images against their list before the first render, and each image
again when it is compared. It refuses an output folder inside them. It ignores inherited `BLENDER_*`
variables, because some of them make Blender's test script overwrite its references.

## Running it

You need Python 3, Bun, `jq`, `oiiotool` on `PATH`, this repository with its dependencies, and

- Blender in a folder of its own, see below
- the Blender source at the pinned commit, with its test files at `tests/files`
- the native images, one folder per category
- a built Waffle OS checkout with its dependencies. Its session must add
  `globalThis.__WAFFLE_EXTRA_RECEIPTS__` to `preparedReceipts`, which admits the Blender build. The
  tests use the Playwright version and browser of that checkout. Copy one build to every host.

A hardware receipt names the SHA-256 of the released program. In `packages/blender`,
`bun scripts/cli.ts stage` optimizes it and writes it to `dist/`. `bun scripts/cli.ts install` leaves
the program from before that in `.build/install`, so a run with that folder can't be used for a
receipt. Put the released program and its preparation receipt over a copy of the install. Run this
and the commands below in `packages/blender/tests/scenes`:

```sh
cp -r ../../.build/install release
cp ../../dist/blender.wasm release/
jq '.operations[-1].receipt' ../../dist/blender-program.json >release/blender.receipt.json
```

Render every category, each into a folder of its own. This is the command for `shadow`:

```sh
python3 run-scenes.py shadow --output results/scene-shadow --native native/opengl \
  --install release --blender-source blender --waffle-os waffle-os
```

Then check them together. A set that lacks a category is refused:

```sh
bun check-scenes.ts results/scene-*
```

The folder also gets `report.log`, `daemon.log` and a log of each launch, which are not in the
record. Keep the logs of the launches: `emit` reads them when Wink dropped work or a policy entry
says that it does. The other two are only for reading. Blender's script puts its HTML report next to
the folder. It writes the report again for every five scenes, so for a larger category the page
covers only the last ones and says so.

## Native images

| List                               | GPU         | Images | Backend of desktop Blender |
| ---------------------------------- | ----------- | -----: | -------------------------- |
| `native-images/nvidia-ampere.json` | RTX 3060 Ti |    498 | OpenGL                     |
| `native-images/apple-metal-3.json` | Apple M1    |    496 | Metal                      |

Each list names the Blender 5.2.6 build, the driver and the time of the desktop run, and holds the
SHA-256 of each image. The browser's GPU selects the list. Desktop Blender skips one scene on NVIDIA
and three on Metal, so those are only compared with their reference images.
