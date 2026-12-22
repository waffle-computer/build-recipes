import { execFileSync } from "node:child_process"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { sha256File } from "../scripts/common.ts"

export const MESA_FIXTURE_SOURCE = "meson.build"

export interface MesaFixture {
  /** A git repository that serves its commits by id, like the pinned one. */
  readonly repository: string
  /** Commits `content` as the source file and returns the commit id. */
  readonly commit: (content: string) => string
  /** Writes the archive of `treeish` to `<sha256>.tar.gz` in `archiveDir` and returns the digest. */
  readonly archive: (treeish: string, archiveDir: string) => string
}

/** A small stand-in for Mesa whose archives name their commit, like GitHub's. */
export function createMesaFixture(repository: string): MesaFixture {
  const options = ["-c", "user.name=CI", "-c", "user.email=ci@example.com"].concat([
    "-c",
    "commit.gpgsign=false",
  ])
  const git = (...args: readonly string[]) =>
    execFileSync("git", ["-C", repository].concat(options, args), { encoding: "utf8" }).trim()

  mkdirSync(repository, { recursive: true })
  git("init", "-q")
  git("config", "uploadpack.allowAnySHA1InWant", "true")
  return {
    repository,
    commit: (content) => {
      writeFileSync(join(repository, MESA_FIXTURE_SOURCE), content)
      git("add", MESA_FIXTURE_SOURCE)
      git("commit", "-q", "-m", content.trim())
      return git("rev-parse", "HEAD")
    },
    archive: (treeish, archiveDir) => {
      const staged = join(archiveDir, "staged.tar.gz")
      git("archive", "--format=tar.gz", "--prefix=mesa/", `--output=${staged}`, treeish)
      const sha256 = sha256File(staged)
      renameSync(staged, join(archiveDir, `${sha256}.tar.gz`))
      return sha256
    },
  }
}
