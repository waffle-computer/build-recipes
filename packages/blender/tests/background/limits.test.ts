import assert from "node:assert/strict"
import { afterAll, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { workRoot } from "../../scripts/lock.ts"
import { SessionPool } from "./session-pool.ts"

const DEADLINE_MS = 600_000
const LOGS = join(workRoot, "test-logs")
const MAX_PARALLELISM = 8
mkdirSync(LOGS, { recursive: true })
setDefaultTimeout(DEADLINE_MS)
const pool = new SessionPool(1, DEADLINE_MS, LOGS)
afterAll(() => pool.dispose())

async function run(name: string, python: string, threads = 0): Promise<string> {
  const log = join(LOGS, name + ".log")
  const args = [
    "-b",
    "--factory-startup",
    "-t",
    String(threads),
    "--python-exit-code",
    "1",
    "--python-expr",
    python,
  ]
  const { code, ending } = await pool.run({ args, cwd: "/tmp", log })
  const output = readFileSync(log, "utf8")
  assert.equal(code, 0, ending + "\n" + output)
  return output
}

for (const [requested, expected] of [
  [0, MAX_PARALLELISM],
  [64, MAX_PARALLELISM],
  [2, 2],
] as const) {
  test(`on a many-core host, -t ${requested} gives Blender ${expected} threads`, async () => {
    const output = await run(
      `threads-${requested}`,
      `
import bpy, os
print("processors", os.cpu_count(), "parallelism", bpy.context.scene.render.threads, flush=True)
bpy.ops.mesh.primitive_grid_add(x_subdivisions=256, y_subdivisions=256)
bpy.ops.wm.save_as_mainfile(filepath="/tmp/grid.blend", compress=True)
`,
      requested,
    )
    assert.match(output, /processors (?:1[0-9]|[2-9]\d+) parallelism /)
    assert.ok(output.includes(`parallelism ${expected}\n`), output)
  })
}

test("a PNG too large for linear memory reports an error and leaves the decoder usable", async () => {
  const output = await run(
    "image-limit",
    `
import imbuf, struct, zlib
def chunk(name, data):
    return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))
def png(side, color):
    header = struct.pack(">IIBBBBB", side, side, 8, color, 0, 0, 0)
    return (bytes.fromhex("89504e470d0a1a0a") + chunk(b"IHDR", header) +
            chunk(b"IDAT", zlib.compress(bytes(5))) + chunk(b"IEND", b""))
for color in (6, 0):
    try:
        imbuf.load_from_buffer(png(32768, color) + bytes(524288))
    except ValueError as error:
        print(error, flush=True)
    else:
        raise AssertionError("oversized image accepted")
print("decoded", tuple(imbuf.load_from_buffer(png(1, 6)).size), flush=True)
`,
  )
  assert.match(output, /Uncompressed image size .* exceeds the .* MB limit/)
  assert.match(output, /RGBA image exceeds/)
  assert.match(output, /decoded \(1, 1\)/)
})
