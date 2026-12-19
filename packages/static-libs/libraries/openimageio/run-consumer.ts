/** The program in `consumer/`, which uses the installed library as an application would. */
import assert from "node:assert/strict"
import { CONSUMER_PROGRAM, type LibraryTestContext } from "../../scripts/recipe.ts"

const decoder = new TextDecoder()

/** Runs it with the arguments and returns the lines it prints. */
export type Consumer = (...args: readonly string[]) => Promise<string[]>

export function consumer({ run }: LibraryTestContext): Consumer {
  return async (...args) => {
    const result = await run(CONSUMER_PROGRAM, args)
    const stdout = decoder.decode(result.stdout)
    assert.equal(result.code, 0, `${CONSUMER_PROGRAM} ${args.join(" ")}: ${stdout}${result.stderr}`)
    return stdout.trim().split("\n")
  }
}
