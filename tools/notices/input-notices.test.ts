import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inputNotices, sourceFileNotices } from "./input-notices.ts"

const COPYRIGHT = "Copyright 2001 First"
const UNREAD = /has a notice that cannot be read/

describe("notices of build inputs", () => {
  test.each([
    ["mkbuiltins", `#!/bin/sh -\n# ${COPYRIGHT}\necho\n`, `#!/bin/sh -\n# ${COPYRIGHT}`],
    ["nodetypes", `\n# ${COPYRIGHT}\n`, `# ${COPYRIGHT}`],
    ["nodes.c.pat", `/* ${COPYRIGHT} */\n`, `/* ${COPYRIGHT} */`],
    ["config.hin", `// ${COPYRIGHT}\n`, `// ${COPYRIGHT}`],
    ["builtin.jq", `def f: 1;\n# ${COPYRIGHT}\n`, `# ${COPYRIGHT}`],
    ["scan.y", `/* ${COPYRIGHT} */\n%%\n`, `/* ${COPYRIGHT} */`],
  ])("are read from the comments of %s", (path, text, notice) => {
    expect(inputNotices(path, text)).toEqual([notice])
  })

  test("leave out the manual that follows a framed notice", () => {
    const rule = "#".repeat(40)
    const text = `${rule}\n# ${COPYRIGHT}   #\n${rule}\n#\n# This is the capability table.\n`
    expect(inputNotices("Caps", text)).toEqual([`# ${COPYRIGHT}   #`])
  })

  test("include the plain-text header of a Bash builtin and the comments in its code", () => {
    const text = `This file is caller.def, from which is created caller.c.

${COPYRIGHT}

$PRODUCES caller.c

#include <config.h>
/* Copyright 2002 Second */
`
    const notices = inputNotices("builtins/caller.def", text)
    expect(notices).toEqual([COPYRIGHT, "/* Copyright 2002 Second */"])
  })

  test("include the header a script prints line by line, as ncurses' MKterm.h.awk.in does", () => {
    const text = `# vile:awkmode
function declare_termtype(number,suffix) {
	printf "typedef struct termtype%s {	/* in-core form of terminfo data */\\n", suffix;
	print  "    char  *term_names;		/* str_table offset of term names */"
}
BEGIN {
	rcurl = "}";
	print  "/****************************************************************************"
	print  " * Copyright 2018-2024,2025 Thomas E. Dickey                                *"
	print  " * \\"Software\\"), to deal in the Software without restriction, including      *"
	print  " ****************************************************************************/"
	print  ""
	print  "/* Author: Zeyd M. Ben-Halim <zmbenhal@netcom.com> 1992,1995                */"
`
    const notice = `/****************************************************************************
 * Copyright 2018-2024,2025 Thomas E. Dickey                                *
 * "Software"), to deal in the Software without restriction, including      *
 ****************************************************************************/`
    expect(inputNotices("include/MKterm.h.awk.in", text)).toEqual([notice])
  })

  test("include a table of strings a C program writes", () => {
    const text = `static char *header[] = {\n  "/* ${COPYRIGHT}",\n  "   Terms. */",\n  0\n};\n`
    expect(inputNotices("mkbuiltins.c", text)).toEqual([`/* ${COPYRIGHT}\n   Terms. */`])
  })

  test("include docstrings and templates of a Python script", () => {
    const docstring = `""" Codec registry.\n\nWritten by Someone.\n\n(c) ${COPYRIGHT}\n\n"""\n`
    expect(inputNotices("Lib/codecs.py", docstring)).toEqual([`(c) ${COPYRIGHT}`])
    const template = `import license\nHEADER = """\\\n/*\n * ${COPYRIGHT}\n */\nint table[];\n"""\n`
    expect(inputNotices("gen_table.py", template)).toEqual([`/*\n * ${COPYRIGHT}\n */`])
    expect(inputNotices("gen_table.py", `lines = grammar["copyright"]\n`)).toEqual([])
  })

  test("are none in a file that has none, whatever its type", () => {
    expect(inputNotices("table.xyz", "\n; entries\none\n")).toEqual([])
    expect(inputNotices("one.py", "import license\nlicense.show()\n")).toEqual([])
  })

  test.each([
    ["table.xyz", `; ${COPYRIGHT}\n`],
    ["nodes.c.pat", `/* ${COPYRIGHT} */\n${COPYRIGHT.replace("First", "Second")}\n`],
    ["mkheader.sh", `# ${COPYRIGHT}\ncat <<EOF\n/* Copyright 2002 Second */\nEOF\n`],
    ["grammar.json", `{ "about": "${COPYRIGHT}" }`],
    ["protocol.xml", `<protocol note="${COPYRIGHT}"/>`],
  ])("fail the build when %s has one that is not read", (path, text) => {
    expect(() => inputNotices(path, text)).toThrow(UNREAD)
  })

  test("can be left out for a reason, but not the ones in comments", () => {
    const reason = { "site.py": "Only names the prompt.", "table.xyz": "Not a notice." }
    const site = `# ${COPYRIGHT}\nbuiltins.copyright = printer("Prints the copyright")\n`
    expect(inputNotices("site.py", site, reason)).toEqual([`# ${COPYRIGHT}`])
    expect(inputNotices("table.xyz", `; ${COPYRIGHT}\n`, reason)).toEqual([])
    expect(() => inputNotices("site.py", `# ${COPYRIGHT}\n`, reason)).toThrow(/no notice to leave/)
  })
})

describe("notices of the files a build read", () => {
  let root = ""
  beforeEach(() => {
    root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "input-notices-"))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  test("leave out what a compiled program prints, but not what a generator does", () => {
    writeFileSync(join(root, "main.c"), `puts("${COPYRIGHT}");\n`)
    expect(sourceFileNotices(root, { files: ["main.c"], inputs: [] })).toEqual([])
    const generator = { files: [], inputs: ["main.c"] }
    expect(sourceFileNotices(root, generator)).toEqual([{ path: "main.c", text: COPYRIGHT }])
  })

  test("need no reason for a file that is not an input", () => {
    const stale = { "gone.py": "Was a template." }
    expect(() => sourceFileNotices(root, { files: [], inputs: [] }, stale)).toThrow(
      /no build reads/,
    )
  })
})
