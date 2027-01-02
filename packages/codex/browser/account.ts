import type { RuntimeFilesystem } from "@waffle-os/runtime"
import { LOGS } from "./settings.ts"

const LOGIN = "auth.json"
// Codex renames this file after writing the login. An interruption may leave it behind.
const UNFINISHED_LOGIN = ".auth-"
type Files = Pick<RuntimeFilesystem, "mkdirp" | "listFiles" | "remove" | "sync">

/** Share this between sessions using the same home. Clean logs when the last session stops. */
export function codexAccount(fs: Files, home: string) {
  const folder = home + "/.codex"
  async function loginFiles() {
    try {
      return (await fs.listFiles(folder)).filter((path) => {
        const file = path.slice(folder.length + 1)
        return file === LOGIN || (file.startsWith(UNFINISHED_LOGIN) && !file.includes("/"))
      })
    } catch {
      throw new Error("Could not check the login.")
    }
  }
  async function removeLogin(onlyUnfinished: boolean) {
    try {
      for (const path of await loginFiles()) {
        if (!onlyUnfinished || !path.endsWith("/" + LOGIN)) await fs.remove(path)
      }
      await fs.sync()
    } catch {
      throw new Error("Could not remove the login.")
    }
  }
  async function removeLogs() {
    try {
      await fs.remove(LOGS)
      await fs.sync()
    } catch {
      throw new Error("Could not remove the logs.")
    }
  }
  async function prepare() {
    await fs.mkdirp(folder)
    await removeLogin(true)
  }
  /** Always attempt local cleanup. Never return command output or filesystem error text. */
  async function signOut(run: () => Promise<boolean>) {
    const signedOut = await Promise.resolve()
      .then(run)
      .catch(() => false)
    const loginRemoved = await removeLogin(false).then(
      () => true,
      () => false,
    )
    const logsRemoved = await removeLogs().then(
      () => true,
      () => false,
    )
    return { signedOut, loginRemoved, logsRemoved }
  }
  return {
    prepare,
    hasLogin: async () => (await loginFiles()).some((path) => path.endsWith("/" + LOGIN)),
    removeLogs,
    signOut,
  }
}
