import assert from "node:assert/strict"
import { describe, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readCTestCommands, registeredTests } from "../scripts/registered-tests.ts"
import { parseLfsPointer } from "../scripts/test-data.ts"
import { backgroundArgs } from "./background/invocation.ts"

const OBJECT = "ab".repeat(32)

function readFixture(cmake: string, read: typeof registeredTests = readCTestCommands) {
  const build = mkdtempSync(join(tmpdir(), "blender-registration-"))
  try {
    mkdirSync(join(build, "python"))
    writeFileSync(join(build, "CTestTestfile.cmake"), 'subdirs("python")')
    writeFileSync(join(build, "python/CTestTestfile.cmake"), cmake)
    return read(build, "cmake")
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}

describe("CTest registrations", () => {
  test("sets eight threads before the OBJ and PLY import scripts only", () => {
    const prefix = ["--background", "--python-expr", "setup()"]
    const script = ["--python", "import.py", "--", "--testdir", "/files"]
    const args = prefix.concat(script)
    for (const name of ["io_obj_import", "io_ply_import"]) {
      assert.deepEqual(backgroundArgs({ name, args }), prefix.concat("--threads", "8", script))
    }
    for (const name of ["io_obj_export", "io_ply_export", "io_fbx_import"]) {
      assert.deepEqual(backgroundArgs({ name, args }), args)
    }
  })

  test("keeps the same guest arguments from CMake 3.31 and 4.5", () => {
    const cases = [
      String.raw`add_test([=[geo_node_a/b]=] "/usr/bin/blender" "--background" "--python-expr" "a=\"x\";b='y'" "/d/f.blend")`,
      `add_test("geo_node_a/b" "/usr/bin/blender" "--background" "--python-expr" [[a="x";b='y']] "/d/f.blend")`,
    ]
    for (const command of cases) {
      const cmake = command + '\nset_tests_properties("geo_node_a/b" PROPERTIES ENVIRONMENT "A=1")'
      assert.deepEqual(readFixture(cmake), [
        {
          name: "geo_node_a/b",
          args: ["--background", "--python-expr", `a="x";b='y'`, "/d/f.blend"],
        },
      ])
    }
  })

  test("rejects a test that starts another program", () => {
    assert.throws(
      () => readFixture('add_test([=[a]=] "/usr/bin/python3" "b.py")'),
      /another program/,
    )
  })

  test("rejects empty, partial and duplicate registrations before install", () => {
    const one = 'add_test("a" "/usr/bin/blender" "--background")\n'
    for (const contents of ["", one]) {
      assert.throws(() => readFixture(contents, registeredTests), /Expected 607 Blender tests/)
    }
    assert.throws(() => readFixture(one.repeat(607), registeredTests), /Duplicate CTest name/)
  })
})

describe("test data pointers", () => {
  test("reads the object a pointer names", () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${OBJECT}\nsize 12\n`
    assert.deepEqual(parseLfsPointer(pointer), { oid: OBJECT, size: 12 })
  })

  test("leaves ordinary files alone", () => {
    assert.equal(parseLfsPointer("x,y\n1,2\n"), null)
  })
})
