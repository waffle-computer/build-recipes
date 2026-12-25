# Evidence for Blender's hardware receipts

These notes belong to the two receipts in `blender/` for the program
`835849a30edc2f0874a79e39f8ecb7cf13a1e2e48df945eaff4b1e94b2453869`, built from `ea790098`. The
raw results are kept outside this repository. The hashes below identify them.

| Receipt                         | SHA-256                                                            | Scenes | Passed | Known failures | Skipped | Failed |
| ------------------------------- | ------------------------------------------------------------------ | -----: | -----: | -------------: | ------: | -----: |
| `blender/pc-nvidia-vulkan.json` | `bd67bf473241bf75132aed2a0f2efd20a1a2fa4ced30ac03e9673f08f208be1a` |    499 |    497 |              2 |       0 |      0 |
| `blender/m1-metal.json`         | `d4d1a23e70cf56fe402efe635f0dbd338f2b0dfff81079ab6cd3b22c119cf0dc` |    499 |    494 |              5 |       0 |      0 |

## Scenes

`packages/blender/tests/scenes/run-scenes.py` rendered every category once on each GPU, with one browser
per category. Blender started 224 times per GPU, 112 times to render and 112 times only to report the GPU.
`check-scenes.ts` accepts the folders as one set, and `emit` scored them. No scene is
skipped, so there are no attributions.

Wink lost work in one launch, the one with `displacement/vector_displacement_tangent` on the M1. That
launch also renders `vector_displacement_object`. Rendered alone, `vector_displacement_tangent` prints
exactly the two messages that the policy names, and `vector_displacement_object` prints none.

## `gui-first-light` and `workbench-modeling`

[Run the Workbench modeling test](../../packages/blender/README.md#repeat-the-workbench-modeling-test)
with the staged program and its files. The original runs used these files from
`59b91d5705290b7105ee60f632bfed319a8813b3`. The resource helper now lives in `desktop/`.

| File                                                    | SHA-256                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------ |
| `packages/blender/desktop/blender-guest.ts.in`          | `59576c5cb894fb1924b0fe71a6643c6f468dfa66ce3b713c3d1245d541d06633` |
| `packages/blender/desktop/blender-session.ts.in`        | `47e9f7b1e306006d853b19a61ca09517ef8c1a00631d27b1349bb5907abad957` |
| `packages/blender/desktop/blender-workbench.py`         | `f0c65af127e26061bc906dd0e7bb984cc7f0ebcd2faf74ab389c7723634cfc57` |
| `packages/blender/desktop/blender-workbench.spec.ts.in` | `58ee708d0a0b09e83cdb1ae4c1120471ed4f002a8cb8e9fd5504a831272fdea2` |
| `packages/blender/desktop/workbench.config.ts.in`       | `893a1a5ce4a99e67696abcc650e7e01f7c9b67eb52e9c4a15ebaf223843cbf58` |
| `packages/blender/scripts/workbench-resources.ts`       | `611a1be661105a2c5130a899d03a3d90bd70180d582e8063750d6796d0496e9b` |

`gui-first-light` is `packages/blender/desktop/blender.spec.ts.in` of `ea790098`, also unchanged. Both
suites ran once on each GPU, without retries, with the released program and its files. Desktop Blender
5.2.6 opened the file that `workbench-modeling` saved on each GPU and found the same model.

## Values that need an explanation

- `gl.checks` comes from `packages/wink/tests/wink_blender_caps.c`, which asks for what Blender's OpenGL
  backend checks at its start. It was built with the same driver commit as the program. On both GPUs
  OpenGL offers 12 storage blocks in each stage. On the M1, WebGPU allows only 10 storage buffers in a stage,
  so a shader that uses more loses its work there, as in `vector_displacement_tangent`.
- `adapter.limits` is what the browser reported in the scene runs. The browser gives no description of
  the GPU, so `adapter.description` is the name that the operating system reports.
- `benchmarks` is empty because no benchmark was run.

## Raw results

SHA-256 of the lists with the hash of every file:

| Results                                 | List                                                               |
| --------------------------------------- | ------------------------------------------------------------------ |
| scenes on NVIDIA                        | `687d6a58f0505c894b9773ca0d770b322f04e00b8edbe54322dd47a58d20a439` |
| scenes on the M1                        | `ee00339cc00b5ad18b3828c7f47641b77e9cf105e7bfeebba37d726aa9535786` |
| the two scenes rendered alone on the M1 | `6bdc3466cc4cdf7c6cbf085bcdf54e165b4f0552591eb50031d51fccdc908643` |
| the two suites on NVIDIA                | `f6c888adb41680ee3cb7bfad69f95207e26075385cabb11a5cc1fa7a6e98529f` |
| the two suites on the M1                | `a36a98b2cdf33ed92e36d0f360c02920b052b7dc7f5b779fb221108734ed6ffb` |
