import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  readCommittedSdkLock,
  resolvePinnedWafflifyCli,
  verifyInstalledSdkAgainstLock,
  verifyWafflifyBinaryAbi,
} from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

async function runCli(argv: readonly string[]): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  verifyInstalledSdkAgainstLock(REPO_ROOT, lock)
  const cacheDir = flagValue(argv, "--cache-dir") ?? join(REPO_ROOT, ".waffle-cache", "sdk")
  const outDir = flagValue(argv, "--out-dir") ?? join(cacheDir, "bin", lock.wafflify.sha256)
  const githubEnv = flagValue(argv, "--github-env")
  const resolved = await resolvePinnedWafflifyCli(lock, { cacheDir })
  try {
    mkdirSync(outDir, { recursive: true })
    const destination = join(outDir, "wafflify")
    if (!existsSync(destination)) {
      writeFileSync(destination, readFileSync(resolved.executablePath), { mode: 0o755 })
    }
    const abi = verifyWafflifyBinaryAbi(destination)
    if (githubEnv) {
      appendFileSync(githubEnv, `WAFFLIFY_CLI=${destination}\n`, "utf8")
    }
    process.stdout.write(`${JSON.stringify({ executablePath: destination, abi })}\n`)
  } finally {
    resolved.dispose()
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await runCli(process.argv.slice(2))
}
