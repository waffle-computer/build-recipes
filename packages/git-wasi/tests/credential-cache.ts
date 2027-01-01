import {
  assert,
  expectExecution,
  expectExit,
  stdinCommandRequest,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"

const ACTION = { STORE: "store", GET: "get", EXIT: "exit" } as const
const HOME = "/tmp/cache-test"
const DIRECTORY = HOME + "/private"
const SOCKET = DIRECTORY + "/socket"
const KEY = "protocol=https\nhost=fixture.invalid\n"
const DATA = "username=test\npassword=sample\n"
const ENTRY = KEY + DATA + "\n"
const ANSWER = "capability[]=authtype\n" + DATA
const RIGHTS = 0o777
const PRIVATE = 0o700
const START_LIMIT_MS = 60_000

function request(
  action: (typeof ACTION)[keyof typeof ACTION],
  stdin = "",
  socket = SOCKET,
  timeout = 300,
) {
  return stdinCommandRequest(
    ["git", "credential-cache", "--socket=" + socket, "--timeout=" + timeout, action],
    stdin,
    HOME,
    { HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_EXEC_PATH: "/usr/bin" },
  )
}

async function checkReply(session: FamilyAcceptanceSession) {
  const deadline = performance.now() + START_LIMIT_MS
  // A listening socket can already exist before the first store reaches the daemon.
  while (true) {
    const reply = await session.exec(request(ACTION.GET, KEY + "\n"))
    if (reply.stdout.length) return expectExecution(reply, 0, ANSWER)
    expectExecution(reply, 0, "")
    assert(performance.now() < deadline, "cache never answered the initial store")
  }
}

async function verifyCache(session: FamilyAcceptanceSession) {
  const fs = session.filesystem
  await fs.mkdirp(HOME)
  await fs.chmod(HOME, RIGHTS)
  const loose = await session.exec(request(ACTION.STORE, ENTRY, HOME + "/socket"))
  expectExit(loose.exit, 128)
  assert(
    new TextDecoder()
      .decode(loose.stderr)
      .includes("permissions on your socket directory are too loose"),
    "cache accepted a public directory",
  )
  assert(!(await fs.stat(HOME + "/socket")), "public socket left behind")

  // The command joins its descendants, so wait for the first store only after the daemon exits.
  const store = session.spawn(request(ACTION.STORE, ENTRY))
  try {
    await checkReply(session)
    const dir = await fs.stat(DIRECTORY)
    assert(dir && (dir.mode & RIGHTS) === PRIVATE, "expected a private cache directory")
    assert((await fs.stat(SOCKET))?.kind === "socket", "missing cache socket")
    expectExecution(await session.exec(request(ACTION.STORE, ENTRY, SOCKET, 0)), 0, "")
    expectExecution(await session.exec(request(ACTION.GET, KEY + "\n")), 0, "")
  } finally {
    expectExecution(await session.exec(request(ACTION.EXIT)), 0, "")
    expectExecution({ exit: await store.exit, ...store.output() }, 0, "")
  }
  assert(!(await fs.stat(SOCKET)), "socket survived cache exit")
}

export const cacheCase: FamilyAcceptanceCase = {
  name: "git-wasi credential-cache protects its directory, expires entries and exits",
  family: FAMILY.GIT_WASI,
  run: verifyCache,
}
