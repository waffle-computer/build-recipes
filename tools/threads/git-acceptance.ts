import {
  expectBytes,
  required,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts"
import { encodingScenarios } from "../../packages/git-wasi/tests/encoding-scenarios.ts"
import { cacheCase } from "../../packages/git-wasi/tests/credential-cache.ts"
import { FAMILY } from "../release-schema.ts"
import {
  ATTRIBUTES,
  CLONE_ARGS,
  EntryMask,
  FETCH_ARGS,
  FILTER_CONFIG,
  FILTER_FILES,
  REMOVE_FILTERED,
  SLOW_CHECKOUT,
  type EntryMaskValue,
} from "../../packages/git-wasi/tests/threaded-inputs.ts"

const decoder = new TextDecoder()
const identity = {
  HOME: "/repo",
  PATH: "/usr/bin:/bin",
  GIT_EXEC_PATH: "/usr/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TEMPLATE_DIR: "",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.autoDetach",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.autoDetach",
  GIT_CONFIG_VALUE_1: "false",
  GIT_AUTHOR_NAME: "Waffle CI",
  GIT_AUTHOR_EMAIL: "ci@waffleos.dev",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_NAME: "Waffle CI",
  GIT_COMMITTER_EMAIL: "ci@waffleos.dev",
  GIT_COMMITTER_DATE: "1700000000 +0000",
}

interface GitOptions {
  mask?: EntryMaskValue
  env?: Record<string, string>
  exit?: number
  stderr?: string
}

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

async function git(
  session: FamilyAcceptanceSession,
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
) {
  const { runtime } = session
  const command = options.mask ? "/usr/bin/mask-fixture" : "/bin/git"
  const argv = options.mask ? [options.mask, "/usr/bin/git"].concat(args) : args
  const result = await runtime.run(command, argv, {
    cwd,
    stdout: { limitBytes: FILTER_FILES["big.txt"].length },
    env: { ...identity, ...options.env },
  })
  const stderr = decoder.decode(result.stderr.bytes)
  const label = `git ${args.join(" ")}: ${JSON.stringify(result.exit)} ${stderr}`
  check(result.exit?.kind === "exited" && result.exit.code === (options.exit ?? 0), label)
  check(!result.stderr.truncated && !result.stdout.truncated, label)
  if (options.stderr !== undefined) check(stderr === options.stderr, label)
  return result.stdout.bytes
}

async function verifyDigest(bytes: Uint8Array | undefined, expected: string, label: string) {
  check(bytes, `Missing ${label}`)
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
  check(actual === expected, `${label}: ${actual} did not match native Git ${expected}`)
}

// From the threaded Linux build with the identity, timestamps and files above.
const FILTERED = {
  commit: "1ad6c0d88046f7d63885ae0dc8a182cc8cbf4110",
  tree: "60970cbe834a4fc40bd7fdff0f12b334651e1312",
  commitDigest: "9316498cd7542417f2db4ec65b52b5ea5ff85ed4923728247421a8454ef8b0d3",
  treeDigest: "32f8665e0c44439db13d4f41251101438dcfda766a651ae0d3a264a7e9c9a61c",
}
const FETCHED = {
  commit: "8b7de82c05c0797aac39d0f0be52c93b0cd6a71e",
  tree: "ce72ed2e97f9cc4457c71998ed6c0b01701a30e2",
  commitDigest: "ac3d0807a8b38195095e1981ce0ef54407650b967877a6fc3604402282e58945",
  treeDigest: "d8aad8ed201e7354670cf879a39b372201e721fa78f291dc4645b90d1d75ea9d",
}

async function verifyHead(
  session: FamilyAcceptanceSession,
  cwd: string,
  expected: typeof FILTERED,
) {
  const ids = await git(session, cwd, ["rev-parse", "HEAD", "HEAD^{tree}"])
  check(
    decoder.decode(ids) === `${expected.commit}\n${expected.tree}\n`,
    `${cwd}: unexpected HEAD or tree`,
  )
  await verifyDigest(
    await git(session, cwd, ["cat-file", "commit", "HEAD"]),
    expected.commitDigest,
    "commit",
  )
  await verifyDigest(
    await git(session, cwd, ["cat-file", "tree", "HEAD"]),
    expected.treeDigest,
    "tree",
  )
}

async function filters(session: FamilyAcceptanceSession, mask: EntryMaskValue) {
  const cwd = `/repo/filter-${mask}`
  const fs = session.filesystem
  await fs.mkdirp(cwd)
  await git(session, cwd, ["init", "-q", "-b", "main"])
  await fs.writeFile(`${cwd}/.gitattributes`, ATTRIBUTES)
  for (const [path, text] of Object.entries(FILTER_FILES))
    await fs.writeFile(`${cwd}/${path}`, text)
  const filter = (args: string[], options: GitOptions = {}) =>
    git(session, cwd, FILTER_CONFIG.concat(args), { mask, ...options })
  await filter(["add", "."])
  await git(session, cwd, ["commit", "-q", "-m", "filtered"])
  await verifyHead(session, cwd, FILTERED)
  await verifyDigest(
    await git(session, cwd, ["show", "HEAD:big.txt"]),
    "a3eb3e6e4a31c9dfcc25c0b701c57bba15e5d250522d156767885d8bf565dc97",
    "clean blob",
  )
  for (const path of Object.keys(FILTER_FILES)) await fs.remove(`${cwd}/${path}`)
  await filter(["checkout", "--", "."])
  await verifyDigest(
    await fs.readFile(`${cwd}/big.txt`),
    "00d2c4779f450ca63bfd50d7a9621368781b358da58e4679020380d0b9aeb541",
    "smudged file",
  )
  check(
    decoder.decode(await fs.readFile(`${cwd}/small.txt`)) === FILTER_FILES["small.txt"],
    "small smudge failed",
  )
  await git(session, cwd, ["rm", "-q", "--cached", "small.txt", "big.txt"])
  await filter(["add", "."])
  await git(session, cwd, ["diff", "--cached", "--exit-code"])
  if (mask !== EntryMask.EMPTY) return
  await slowCheckout(session, cwd)
  await git(session, cwd, ["rm", "-q", "--cached", "small.txt", "big.txt"])
  await filter(["add", "small.txt"], { env: { REJECT_INPUT: "1" }, exit: 128 })
  await filter(["add", "big.txt"], { env: { CLOSE_INPUT: "1" } })
  check(
    decoder.decode(await git(session, cwd, ["show", ":big.txt"])) === "closed\n",
    "early close failed",
  )
}

async function slowCheckout(session: FamilyAcceptanceSession, cwd: string) {
  for (const args of REMOVE_FILTERED) await git(session, cwd, args)
  const terminal = session.runtime.openTerminal({ cols: 80, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const { exit } = await session.runtime.spawn("/bin/git", SLOW_CHECKOUT.args, {
      cwd,
      env: { ...identity, ...SLOW_CHECKOUT.env },
      terminal,
      deadlineMs: 60_000,
    }).result
    check(exit?.kind === "exited" && exit.code === 0, JSON.stringify(exit))
  } finally {
    terminal.close()
  }
  const text = await output
  check(text.startsWith(SLOW_CHECKOUT.progress), `Missing checkout progress: ${text}`)
  for (const [path, data] of Object.entries(FILTER_FILES)) {
    const bytes = await session.filesystem.readFile(`${cwd}/${path}`)
    check(decoder.decode(bytes) === data, `Incomplete checkout of ${path}`)
  }
}

async function transport(session: FamilyAcceptanceSession) {
  const origin = "/repo/origin"
  const clone = "/repo/clone"
  await session.filesystem.mkdirp(origin)
  await git(session, origin, ["init", "-q", "-b", "main"])
  await session.filesystem.writeFile(`${origin}/note.txt`, "initial\n")
  await git(session, origin, ["add", "."])
  await git(session, origin, ["commit", "-q", "-m", "initial"])
  await git(session, "/repo", CLONE_ARGS)
  await verifyDigest(
    await session.filesystem.readFile(`${clone}/note.txt`),
    "da68f54607d5f5644954096ce1597c006c5bb9f2497e07441bf064b81003ef8a",
    "clone",
  )
  await session.filesystem.writeFile(`${origin}/note.txt`, "update 1\n")
  await git(session, origin, ["commit", "-q", "-am", "update 1"])
  await git(session, clone, FETCH_ARGS)
  await git(session, clone, ["merge", "-q", "--ff-only", "origin/main"])
  await git(session, clone, ["fsck", "--full"], { stderr: "" })
  await verifyHead(session, clone, FETCHED)
  await verifyDigest(
    await session.filesystem.readFile(`${clone}/note.txt`),
    "b35fadcb319f203d23bd621f062f37b1022172fe959f54a8aac38c5f01c2c2fc",
    "fast-forward",
  )
}

async function maintenance(session: FamilyAcceptanceSession) {
  const cwd = "/repo/maintenance"
  await session.filesystem.mkdirp(cwd)
  await git(session, cwd, ["init", "-q", "-b", "main"])
  const trace = "/repo/maintenance.jsonl"
  await git(
    session,
    cwd,
    ["-c", "core.hooksPath=/hooks", "commit", "--allow-empty", "-q", "-m", "hook"],
    { env: { GIT_TRACE2_EVENT: trace }, stderr: "pre-commit hook passed\n" },
  )
  const events = decoder
    .decode(await session.filesystem.readFile(trace))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const child = events.find(
    (event) => event.event === "child_start" && event.argv.includes("maintenance"),
  )
  check(
    child?.argv.includes("--auto") && child.argv.includes("--no-detach"),
    "missing foreground maintenance",
  )
  check(
    events.some(
      (event) =>
        event.event === "child_exit" &&
        event.sid === child.sid &&
        event.child_id === child.child_id &&
        event.code === 0,
    ),
    "maintenance did not complete",
  )
}

async function encodings(session: FamilyAcceptanceSession) {
  for (const [index, scenario] of encodingScenarios.entries()) {
    const cwd = `/repo/encoding-${index}`
    await session.filesystem.mkdirp(cwd)
    for (const step of scenario.steps) await encodingStep(session, cwd, step)
  }
}

async function encodingStep(
  session: FamilyAcceptanceSession,
  cwd: string,
  step: (typeof encodingScenarios)[number]["steps"][number],
) {
  const fs = session.filesystem
  if (step.kind === "write") return fs.writeFile(`${cwd}/${step.path}`, step.text)
  if (step.kind === "remove") return fs.remove(`${cwd}/${step.path}`)
  const stdout = await git(session, cwd, step.args, { exit: step.expectExit })
  if (step.expectStdout !== undefined) expectBytes(stdout, step.expectStdout, step.args.join(" "))
  for (const [path, bytes] of Object.entries(step.checkFiles ?? {})) {
    expectBytes(required(await fs.readFile(`${cwd}/${path}`), path), bytes, path)
  }
}

export const gitThreadCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "git-wasi threaded external clean/smudge filters",
    family: FAMILY.GIT_WASI,
    run: async (session) => {
      for (const mask of Object.values(EntryMask)) await filters(session, mask)
    },
  },
  {
    name: "git-wasi clone --no-local, incremental fetch, fast-forward and fsck",
    family: FAMILY.GIT_WASI,
    run: transport,
  },
  {
    name: "git-wasi pre-commit hook and foreground maintenance",
    family: FAMILY.GIT_WASI,
    run: maintenance,
  },
  cacheCase,
  {
    name: "git-wasi commit, patch and working tree encodings",
    family: FAMILY.GIT_WASI,
    run: encodings,
  },
]
