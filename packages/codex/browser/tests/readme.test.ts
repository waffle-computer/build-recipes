import { test } from "bun:test"
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join } from "node:path"

test("the README example type checks against the public exports", () => {
  const root = join(import.meta.dirname, "..")
  const readme = readFileSync(join(root, "README.md"), "utf8")
  const example = readme.split("```ts\n")[1].split("```")[0]
  const dir = mkdtempSync(join(root, ".example-"))
  try {
    writeFileSync(join(dir, "example.ts"), example)
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.json", include: ["example.ts"] }),
    )
    execFileSync(join(root, "../../../node_modules/.bin/tsc"), ["-p", dir], { stdio: "inherit" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60000)
