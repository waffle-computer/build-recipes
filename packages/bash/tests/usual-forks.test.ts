import assert from "node:assert/strict"
import { resolve } from "node:path"
import { test } from "node:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import {
  BASH_TERMCAP,
  SHELL_PROMPT,
  startWafflePtyShell,
} from "../../../scripts/shell-wasi-harness.ts"
import { serveCopies } from "../../../tools/acceptance/copies-server.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { BASH_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import { bashPackageRoot } from "../scripts/build-bash.ts"

const BASH = "/usr/bin/bash"
const DIST = resolve(bashPackageRoot, "dist")
const SOURCED = "/tmp/sourced.sh"
const TRUE = `${BASH} -c :`

/** A fork in each of these goes on in functions of the first file. */
const USUAL: Readonly<Record<string, string>> = {
  "a command": `${TRUE}; echo ok`,
  "a pipeline": "echo ok | while read -r line; do echo $line; done",
  "a command substitution": 'x=$(echo ok); echo "$x"',
  "a substitution in an argument": 'echo "$(echo ok)"',
  "a subshell": "(echo ok)",
  "a command in a subshell": `(${TRUE}; echo ok)`,
  "a job in the background": "echo ok & wait",
  "a function": `f() { ${TRUE}; echo ok; }; f`,
  "a function in a pipeline": "f() { echo ok; }; f | while read -r line; do echo $line; done",
  "a local variable": "f() { local x=$(echo ok); echo $x; }; f",
  "a condition": `if ${TRUE} && ! false; then echo ok; fi`,
  "a for loop": `for x in 1; do ${TRUE}; done; echo ok`,
  "a while loop": `x=0; while ((x++ < 1)); do ${TRUE}; done; echo ok`,
  "a case": `case a in a) ${TRUE};; esac; echo ok`,
  "a test": "[[ $(echo a) == a ]] && echo ok",
  arithmetic: "((x = $(echo 1) + 1)); [ $x = 2 ] && echo ok",
  "an array": "x=($(echo no ok)); echo ${x[1]}",
  redirections: `{ ${TRUE}; echo ok; } 2>/dev/null >/tmp/out; read -r x </tmp/out; echo $x`,
  "a here-document": "while read -r x; do echo $x; done <<END\n$(echo ok)\nEND",
  "a process substitution": "read -r x < <(echo ok); echo $x",
  eval: `eval '${TRUE}; echo ok'`,
  "a sourced file": `. ${SOURCED}`,
  "a builtin in a pipeline": `eval '${TRUE}; echo ok' | while read -r x; do echo $x; done`,
  "a trap": `trap '${TRUE}; echo ok' EXIT`,
  "a trap for a signal": `trap '${TRUE}; echo ok' USR1; kill -USR1 $$`,
  "a command with exec": `exec ${BASH} -c '${TRUE}; echo ok'`,
  "a script": `${BASH} ${SOURCED}; :`,
  "a script on standard input": `${BASH} <${SOURCED}; :`,
  "a command after `command`": `command ${TRUE}; echo ok`,
  "a timed command": `TIMEFORMAT=; time ${TRUE} 2>/dev/null; echo ok`,
  "a coprocess": 'coproc { echo ok; }; read -r x <&"${COPROC[0]}"; echo $x',
}
/** `mapfile` calls the shell back from a function that hardly any script forks in. */
const UNUSUAL = `f() { ${TRUE}; }; mapfile -c 1 -C f x <<<a; echo ok`

interface TypedCase {
  /** A line that prepares the shell. */
  readonly line: string
  /** What is typed at the next prompt, or nothing when the prompt itself forks. */
  readonly keys?: string
  /** What the terminal then shows. */
  readonly shows: string
}
/** The same for what a user types at the prompt. */
const TYPED: Readonly<Record<string, TypedCase>> = {
  "a prompt that starts a command": { line: "PS1='$(echo ok)> '", shows: "ok> " },
  "a completion that starts a command": {
    line: "f() { COMPREPLY=($(echo word)); }; complete -F f :",
    keys: ": \t",
    shows: ": word",
  },
  "a key that starts a command": {
    line: `bind -x '"\\C-t": ${TRUE}; echo pressed'`,
    keys: "\x14",
    shows: "pressed",
  },
}

/** The files of copies that `bash` asks for while `use` runs it. */
async function copiesRequested(use: (runtime: Runtime) => Promise<void>): Promise<string[]> {
  const server = await serveCopies(DIST)
  const runtime = createRuntime()
  try {
    const bash = loadStagedProgramPackage({
      name: FAMILY.BASH,
      distDir: DIST,
      programs: [{ id: BASH_PROGRAM_ID, path: BASH }],
      copiesAddress: server.address,
    })
    await runtime.programs.onDemand(bash)
    await runtime.filesystem.mkdirp("/tmp")
    await runtime.filesystem.writeFile(SOURCED, `${TRUE}; echo ok\n`)
    await use(runtime)
    return server.requested()
  } finally {
    await runtime.dispose()
    await server.stop()
  }
}

async function runScript(runtime: Runtime, script: string): Promise<void> {
  const { exit, stdout, stderr } = await runtime.run(BASH, ["-c", script])
  const output = [stdout, stderr].map(({ bytes }) => new TextDecoder().decode(bytes))
  assert.deepEqual({ output, code: exit?.code }, { output: ["ok\n", ""], code: 0 })
}

async function typeAtPrompt(runtime: Runtime, { line, keys, shows }: TypedCase): Promise<void> {
  const pty = startWafflePtyShell(runtime, BASH, ["--norc", "--noprofile", "-i"], {
    TERMCAP: BASH_TERMCAP,
  })
  try {
    let cursor = await pty.waitFor(SHELL_PROMPT)
    await pty.send(`${line}\n`)
    if (keys !== undefined) {
      cursor = await pty.waitFor(SHELL_PROMPT, cursor)
      await pty.send(keys)
    }
    await pty.waitFor(shows, cursor)
  } finally {
    await pty.close()
  }
}

for (const [name, script] of Object.entries(USUAL)) {
  test(`${name} loads only the first file of copies`, async () => {
    const copies = await copiesRequested((runtime) => runScript(runtime, script))
    assert.deepEqual(copies, [`${BASH_PROGRAM_ID}.fork.wasm`])
  })
}

for (const [name, typed] of Object.entries(TYPED)) {
  test(`${name} loads only the first file of copies`, async () => {
    const copies = await copiesRequested((runtime) => typeAtPrompt(runtime, typed))
    assert.deepEqual(copies, [`${BASH_PROGRAM_ID}.fork.wasm`])
  })
}

// It also shows that the runtime takes the first file. Without that it makes all copies itself, and asks for no other.
test("a callback of mapfile loads the second file too", async () => {
  const copies = await copiesRequested((runtime) => runScript(runtime, UNUSUAL))
  assert.deepEqual(copies, [`${BASH_PROGRAM_ID}.fork.wasm`, `${BASH_PROGRAM_ID}.fork-rest.wasm`])
})
