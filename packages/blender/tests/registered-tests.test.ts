import assert from "node:assert/strict"
import { describe, test } from "bun:test"
import { parseRegisteredTests } from "../scripts/registered-tests.ts"
import { parseLfsPointer } from "../scripts/test-data.ts"

const OBJECT = "ab".repeat(32)

describe("CTest registrations", () => {
  test("reads each test's name and Blender arguments", () => {
    const cmake = [
      "# CMake generated Testfile",
      'add_test([=[geo_node_a/b]=] "/usr/bin/blender" "--python-expr" "a=\\"x\\";b=\'y\'" "/d/f.blend")',
      'set_tests_properties([=[geo_node_a/b]=] PROPERTIES  ENVIRONMENT "A=1")',
      'subdirs("python")',
    ].join("\n")
    assert.deepEqual(parseRegisteredTests(cmake), [
      { name: "geo_node_a/b", args: ["--python-expr", "a=\"x\";b='y'", "/d/f.blend"] },
    ])
  })

  test("rejects a test that starts another program", () => {
    assert.throws(
      () => parseRegisteredTests('add_test([=[a]=] "/usr/bin/python3" "b.py")'),
      /another program/,
    )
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
