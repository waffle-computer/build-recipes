// Commands of every day that start another program and that no other scenario runs: pagers, editors, hooks,
// patches chosen by hand, and work with a remote repository.
import { FixtureName } from "./fixtures.ts"
import { base, conflict, withBranch, type GitScenario, type ScenarioStep } from "./scenarios.ts"
import { CLONE_ARGS } from "./threaded-inputs.ts"

const g = (...args: string[]): ScenarioStep => ({ kind: "git", args })
const w = (path: string, text: string): ScenarioStep => ({ kind: "write", path, text })
const hook = (name: string): ScenarioStep => ({
  kind: "install-hook",
  path: `.git/hooks/${name}`,
  fixture: FixtureName.HOOK,
})
const paged = (...args: string[]): ScenarioStep => ({
  kind: "git",
  args: ["-c", `core.pager=${FixtureName.PAGER}`].concat(args),
  clearEnv: ["GIT_PAGER"],
  pty: true,
})
const edited = (...args: string[]): ScenarioStep => ({
  kind: "git",
  args: ["-c", "core.editor=true"].concat(args),
  clearEnv: ["GIT_EDITOR", "GIT_MERGE_AUTOEDIT"],
})

const PAGED: readonly (readonly string[])[] = [
  ["show"],
  ["diff", "HEAD~"],
  ["diff", "--cached"],
  ["branch"],
  ["tag"],
  // Without the commit it prints the time of day for a line that is only staged.
  ["blame", "HEAD", "a.txt"],
  ["grep", "one"],
  ["reflog"],
  ["stash", "list"],
  ["shortlog", "HEAD"],
]
const EDITED: readonly (readonly string[])[] = [
  ["commit", "--amend"],
  ["tag", "-a", "v1", "-m", "first", "-e"],
  ["merge", "--edit", "--no-ff", "topic"],
  ["branch", "--edit-description"],
  ["notes", "add", "-m", "note", "-e"],
  ["config", "--edit"],
  ["rebase", "-i", "HEAD~"],
]
/** These go on in a part of `run_sequencer` that the optimizer made a function without a name, so no list can have it. */
const EDITED_OUTSIDE_THE_LIST: readonly (readonly string[])[] = [
  ["revert", "--edit", "HEAD"],
  ["cherry-pick", "--edit", "topic"],
]
const BY_HAND: readonly (readonly string[])[] = [
  ["add", "-p"],
  ["commit", "-p", "-m", "chosen"],
  ["checkout", "-p"],
  ["restore", "-p"],
  ["reset", "-p"],
  ["stash", "push", "-p"],
]

const cloned: readonly ScenarioStep[] = [
  g("init", "-q", "-b", "main", "origin"),
  w("origin/note.txt", "initial\n"),
  g("-C", "origin", "add", "."),
  g("-C", "origin", "commit", "-q", "-m", "initial"),
  g(...CLONE_ARGS),
  w("origin/note.txt", "update\n"),
  g("-C", "origin", "commit", "-q", "-am", "update"),
]

const editorScenario = (args: readonly string[]): GitScenario => ({
  name: `${args.join(" ")} with an editor`,
  area: "editor",
  steps: withBranch.concat([edited(...args), g("log", "--oneline", "--all")]),
})

export const EVERYDAY_SCENARIOS: readonly GitScenario[] = [
  PAGED.map((args): GitScenario => ({
    name: `${args.join(" ")} in a pager`,
    area: "pager",
    steps: withBranch.concat([w("a.txt", "one\nstaged\n"), g("add", "a.txt"), paged(...args)]),
  })),
  EDITED.map(editorScenario),
  EDITED_OUTSIDE_THE_LIST.map((args): GitScenario => ({
    ...editorScenario(args),
    forksUnusually: true,
  })),
  BY_HAND.map((args): GitScenario => ({
    name: `${args.join(" ")} without an answer`,
    area: "patch",
    steps: withBranch.concat([w("a.txt", "one\nchanged\n"), g(...args), g("status", "-s")]),
  })),
  [
    {
      name: "textconv in show, log and diff --cached",
      area: "diff",
      steps: base.concat([
        g("config", "diff.tconv.textconv", FixtureName.TEXTCONV),
        w(".gitattributes", "*.tc diff=tconv\n"),
        w("sample.tc", "hello world\n"),
        g("add", "."),
        g("diff", "--cached"),
        g("commit", "-q", "-m", "add-tc"),
        g("show"),
        g("log", "-p", "-1"),
      ]),
    },
    {
      name: "hooks of switch, merge, commit and rebase",
      area: "hooks",
      steps: withBranch.concat(
        ["post-checkout", "post-merge", "commit-msg", "post-commit", "pre-rebase"].map(hook),
        [
          g("switch", "topic"),
          g("checkout", "main"),
          g("merge", "--no-edit", "topic"),
          g("commit", "--allow-empty", "-m", "nothing"),
          g("rebase", "HEAD~"),
        ],
      ),
    },
    {
      name: "a rebase that goes on after a conflict",
      area: "rebase",
      steps: conflict.concat([
        g("rebase", "topic"),
        w("a.txt", "one\nBOTH\nthree\n"),
        g("add", "a.txt"),
        g("rebase", "--continue"),
        g("log", "--oneline"),
      ]),
    },
    {
      name: "a merge and a rebase that stash changes",
      area: "merge",
      steps: withBranch.concat([
        w("dir/b.txt", "bee\nbuzz\nchanged\n"),
        g("merge", "--autostash", "--no-edit", "topic"),
        g("rebase", "--autostash", "HEAD~"),
        g("status", "-s"),
      ]),
    },
    {
      name: "pull",
      area: "transport",
      steps: cloned.concat([g("-C", "clone", "pull", "-q"), g("-C", "clone", "log", "--oneline")]),
    },
    {
      name: "pull --rebase",
      area: "transport",
      steps: cloned.concat([
        w("clone/own.txt", "own\n"),
        g("-C", "clone", "add", "."),
        g("-C", "clone", "commit", "-q", "-m", "own"),
        g("-C", "clone", "pull", "-q", "--rebase"),
        g("-C", "clone", "log", "--oneline"),
      ]),
    },
    {
      name: "fetch --all and ls-remote",
      area: "transport",
      steps: cloned.concat([
        g("-C", "clone", "ls-remote", "origin"),
        g("-C", "clone", "fetch", "-q", "--all"),
        // It prints this address, and an absolute one is not the same for the native git.
        g("-C", "clone", "remote", "set-url", "origin", "../origin/.git"),
        g("-C", "clone", "remote", "show", "origin"),
      ]),
    },
    {
      name: "push",
      area: "transport",
      steps: cloned.concat([
        // The setup's own settings don't reach the process that receives the push.
        g("-C", "origin", "config", "maintenance.autoDetach", "false"),
        g("-C", "clone", "push", "-q", "origin", "HEAD:refs/heads/side"),
        g("-C", "origin", "log", "--oneline", "side"),
      ]),
    },
  ],
].flat()
