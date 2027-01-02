import { test } from "bun:test"
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join } from "node:path"

test("the README examples type check against the public exports", () => {
  const root = join(import.meta.dirname, "..")
  const readme = readFileSync(join(root, "README.md"), "utf8")
  const examples = readme
    .split("```ts\n")
    .slice(1)
    .map((block) => block.split("```")[0])
  const dir = mkdtempSync(join(root, ".example-"))
  try {
    for (const [index, code] of examples.entries())
      writeFileSync(join(dir, "example-" + index + ".ts"), code)
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.json", include: ["*.ts"] }),
    )
    execFileSync(join(root, "../../../node_modules/.bin/tsc"), ["-p", dir], { stdio: "inherit" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60000)
