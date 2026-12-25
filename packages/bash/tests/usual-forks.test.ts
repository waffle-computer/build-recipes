import assert from "node:assert/strict"
import { resolve } from "node:path"
import { test } from "node:test"
import { createRuntime } from "@waffle-os/runtime"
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

async function copiesRequested(script: string): Promise<string[]> {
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
    const { exit, stdout, stderr } = await runtime.run(BASH, ["-c", script])
    const output = [stdout, stderr].map(({ bytes }) => new TextDecoder().decode(bytes))
    assert.deepEqual({ output, code: exit?.code }, { output: ["ok\n", ""], code: 0 })
    return server.requested()
  } finally {
    await runtime.dispose()
    await server.stop()
  }
}

for (const [name, script] of Object.entries(USUAL)) {
  test(`${name} loads only the first file of copies`, async () => {
    assert.deepEqual(await copiesRequested(script), [`${BASH_PROGRAM_ID}.fork.wasm`])
  })
}

// It also shows that the runtime takes the first file. Without that it makes all copies itself, and asks for no other.
test("a callback of mapfile loads the second file too", async () => {
  assert.deepEqual(await copiesRequested(UNUSUAL), [
    `${BASH_PROGRAM_ID}.fork.wasm`,
    `${BASH_PROGRAM_ID}.fork-rest.wasm`,
  ])
})
