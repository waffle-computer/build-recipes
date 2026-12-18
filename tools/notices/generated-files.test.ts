import { describe, expect, test } from "bun:test"
import { generatorInputNotices, parseGeneratedFiles } from "./generated-files.ts"

const COPYRIGHT = "Copyright 2001 First"

describe("notices of generator inputs", () => {
  test.each([
    ["mkbuiltins", `#!/bin/sh -\n# ${COPYRIGHT}\necho\n`, `#!/bin/sh -\n# ${COPYRIGHT}`],
    ["nodetypes", `# ${COPYRIGHT}\n`, `# ${COPYRIGHT}`],
    ["MKterm.h.awk.in", `# ${COPYRIGHT}\n`, `# ${COPYRIGHT}`],
    ["nodes.c.pat", `/* ${COPYRIGHT} */\n`, `/* ${COPYRIGHT} */`],
    ["config.hin", `/* ${COPYRIGHT} */\n`, `/* ${COPYRIGHT} */`],
    ["builtin.jq", `def f: 1;\n# ${COPYRIGHT}\n`, `# ${COPYRIGHT}`],
    ["scan.y", `/* ${COPYRIGHT} */\n%%\n`, `/* ${COPYRIGHT} */`],
  ])("are read from %s", (path, text, notice) => {
    expect(generatorInputNotices(path, text)).toEqual([notice])
  })

  test("leave out the manual that follows a framed notice", () => {
    const rule = "#".repeat(40)
    const text = `${rule}\n# ${COPYRIGHT}   #\n${rule}\n#\n# This is the capability table.\n`
    expect(generatorInputNotices("Caps", text)).toEqual([`# ${COPYRIGHT}   #`])
  })

  test("include the plain-text header of a Bash builtin and the comments in its code", () => {
    const text = `This file is caller.def, from which is created caller.c.

${COPYRIGHT}

$PRODUCES caller.c

#include <config.h>
/* Copyright 2002 Second */
`
    const notices = generatorInputNotices("builtins/caller.def", text)
    expect(notices).toEqual([COPYRIGHT, "/* Copyright 2002 Second */"])
  })

  test("cannot be read from an unknown kind of file", () => {
    expect(() => generatorInputNotices("table.xyz", COPYRIGHT)).toThrow(/No comment syntax/)
  })
})

test("a generated file without an origin is rejected", () => {
  const generated = { from: { "<source>/one.c": [] }, written: {} }
  expect(() => parseGeneratedFiles(generated, "list")).toThrow(/one\.c needs the upstream files/)
})
