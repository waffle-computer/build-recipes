import { encodingScenarios } from "./encoding-scenarios.ts"
import { FixtureName } from "./fixtures.ts"
import type { GitScenario, ScenarioStep } from "./scenarios.ts"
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
} from "./threaded-inputs.ts"

type GitStep = Extract<ScenarioStep, { kind: "git" }>
function git(...args: string[]): GitStep {
  return { kind: "git", args, expectExit: 0 }
}
function write(path: string, text: string): ScenarioStep {
  return { kind: "write", path, text }
}
const filterSetup = [git("init", "-q", "-b", "main"), write(".gitattributes", ATTRIBUTES)].concat(
  Object.entries(FILTER_FILES).map(([path, text]) => write(path, text)),
)

function filterScenario(mask: EntryMaskValue): GitScenario {
  const filtered = (...args: string[]): GitStep => ({
    ...git(...FILTER_CONFIG, ...args),
    mask,
    threads: 2,
  })
  return {
    name: `clean/smudge with ${mask} entry mask`,
    area: "filters",
    steps: filterSetup.concat([
      filtered("add", "."),
      git("commit", "-q", "-m", "filtered"),
      git("rev-parse", "HEAD", "HEAD^{tree}"),
      { ...git("show", "HEAD:small.txt"), expectStdoutPrefix: "AlphA\n" },
      git("show", "HEAD:big.txt"),
      { kind: "remove", path: "small.txt" },
      { kind: "remove", path: "big.txt" },
      { ...filtered("checkout", "--", "."), checkFiles: FILTER_FILES },
      git("rm", "-q", "--cached", "small.txt", "big.txt"),
      filtered("add", "."),
      git("diff", "--cached", "--exit-code"),
    ]),
  }
}

export function transportScenario(updates: number): GitScenario {
  const steps: ScenarioStep[] = [
    git("init", "-q", "-b", "main", "origin"),
    write("origin/note.txt", "initial\n"),
    git("-C", "origin", "add", "."),
    git("-C", "origin", "commit", "-q", "-m", "initial"),
    // The one thread takes the pack from the connection. index-pack starts its own only for a pack with deltas.
    { ...git(...CLONE_ARGS), transport: "index-pack", threads: 1 },
  ]
  for (let n = 1; n <= updates; n++) {
    steps.push(
      write("origin/note.txt", `update ${n}\n`),
      git("-C", "origin", "commit", "-q", "-am", `update ${n}`),
      { ...git("-C", "clone", ...FETCH_ARGS), transport: "unpack-objects", threads: 1 },
      git("-C", "clone", "rev-parse", "origin/main"),
    )
  }
  steps.push(
    {
      ...git("-C", "clone", "merge", "-q", "--ff-only", "origin/main"),
      checkFiles: { "clone/note.txt": `update ${updates}\n` },
    },
    git("-C", "clone", "rev-parse", "HEAD", "HEAD^{tree}"),
    git("-C", "clone", "fsck", "--full"),
  )
  return {
    name: `clone --no-local and ${updates} consecutive incremental fetches, fast-forward and fsck`,
    area: "transport",
    steps,
  }
}

function preloadBoundary(): GitScenario {
  const files = Array.from({ length: 2499 }, (_, index) => write(`dir/file-${index}`, "tracked\n"))
  const steps: ScenarioStep[] = [git("init", "-q", "-b", "main")]
  return {
    name: "preload four workers at 2499 entries and opt out at 2500",
    area: "index",
    steps: steps.concat(files, [
      git("add", "."),
      { ...git("diff", "--exit-code"), threads: 4 },
      write("last", "tracked\n"),
      git("-c", "core.preloadindex=false", "add", "last"),
      { ...git("-c", "core.preloadindex=false", "diff", "--exit-code"), threads: 0 },
    ]),
  }
}

export const THREADED_SCENARIOS: readonly GitScenario[] = Object.values(EntryMask)
  .map(filterScenario)
  .concat([
    {
      name: "required filter failure",
      area: "filters",
      steps: filterSetup.concat([
        {
          ...git(...FILTER_CONFIG, "add", "small.txt"),
          env: { REJECT_INPUT: "1" },
          expectExit: 128,
          threads: 1,
        },
      ]),
    },
    {
      name: "early filter pipe closure",
      area: "filters",
      steps: filterSetup.concat([
        {
          ...git(...FILTER_CONFIG, "add", "big.txt"),
          env: { CLOSE_INPUT: "1" },
          threads: 1,
        },
        { ...git("show", ":big.txt"), expectStdoutPrefix: "closed\n" },
      ]),
    },
    {
      name: "checkout updates the terminal while smudge children run",
      area: "filters",
      steps: filterSetup.concat(
        [git(...FILTER_CONFIG, "add", "."), git("commit", "-q", "-m", "filtered")],
        REMOVE_FILTERED.map((args) => git(...args)),
        [
          {
            ...git(...SLOW_CHECKOUT.args),
            env: SLOW_CHECKOUT.env,
            pty: true,
            expectStdoutPrefix: SLOW_CHECKOUT.progress,
            checkFiles: FILTER_FILES,
          },
        ],
        // Without a delay every meter that is on prints at once, so these three are really off.
        [
          { args: [], expectStderrExact: "Switched to branch 'main'\n" },
          {
            args: ["--no-progress"],
            pty: true,
            expectStdoutPrefix: "Switched to branch 'main'\r\n",
          },
          { args: ["-q"], pty: true },
        ].flatMap(({ args, ...expected }) => [
          git(...FILTER_CONFIG, "checkout", "-q", "without-files"),
          {
            ...git(...FILTER_CONFIG, "checkout", ...args, "main"),
            env: { GIT_PROGRESS_DELAY: "0" },
            checkFiles: FILTER_FILES,
            ...expected,
          },
        ]),
        [
          { ...git(...FILTER_CONFIG, "status"), env: { GIT_TEST_UF_DELAY_WARNING: "1" } },
          {
            ...git(...FILTER_CONFIG, "-c", "advice.statusUoption=false", "status"),
            env: { GIT_TEST_UF_DELAY_WARNING: "1" },
          },
          {
            ...git("log", "--graph", "--all", "--format=%s"),
            env: { GIT_PAGER: FixtureName.PAGER },
            pty: true,
            markerFile: "/tmp/graph.txt",
          },
        ],
      ),
    },
    {
      name: "generated configuration names match native Git",
      area: "help",
      steps: [git("help", "--config")],
    },
    transportScenario(1),
    preloadBoundary(),
    {
      name: "hook and foreground maintenance",
      area: "maintenance",
      steps: [
        git("init", "-q", "-b", "main"),
        { kind: "install-hook", path: ".git/hooks/pre-commit", fixture: FixtureName.HOOK },
        write("a", "hook\n"),
        git("add", "."),
        { ...git("commit", "-q", "-m", "hook"), expectStderrExact: "pre-commit hook passed\n" },
        git("maintenance", "run", "--auto", "--no-detach"),
        git("rev-parse", "HEAD", "HEAD^{tree}"),
      ],
    },
  ])
  .concat(encodingScenarios)
