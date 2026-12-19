import assert from "node:assert/strict"
import type { RegisteredTest } from "../../scripts/registered-tests.ts"

// Blender partitions edges by thread count on meshes with at least 1,000 faces.
// These two reports compare edges in index order and match at eight threads.
const IMPORT_THREADS = "8"

export function backgroundArgs({ name, args }: RegisteredTest): readonly string[] {
  if (name !== "io_obj_import" && name !== "io_ply_import") return args
  const script = args.indexOf("--python")
  assert.ok(script >= 0, `Missing Python script for ${name}`)
  return args.toSpliced(script, 0, "--threads", IMPORT_THREADS)
}
