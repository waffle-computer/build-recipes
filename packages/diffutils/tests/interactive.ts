import { assert, type FamilyAcceptanceSession } from "../../../tools/acceptance/session.ts"
import recording from "./sdiff-recording.json" with { type: "json" }
import {
  follow,
  SESSION_ARGS,
  SESSION_ENVIRONMENT,
  sessions,
  sessionText,
  TERMINAL_SIZE,
  type RecordedSession,
  type SdiffSession,
} from "./sdiff-sessions.ts"

const FOLDER = "/tmp/sdiff"
const DEADLINE_MS = 60_000
const encoder = new TextEncoder()

async function play(
  { runtime, filesystem }: FamilyAcceptanceSession,
  item: SdiffSession,
): Promise<RecordedSession> {
  await filesystem.writeFile(`${FOLDER}/a`, item.a)
  await filesystem.writeFile(`${FOLDER}/b`, item.b)
  await filesystem.writeFile(`${FOLDER}/editor`, item.editor)
  const files = await filesystem.root("/")
  try {
    await files.chmod(`${FOLDER}/editor`, 0o755)
  } finally {
    await files.close()
  }

  const terminal = runtime.openTerminal(TERMINAL_SIZE)
  const reader = follow(item, (text) => {
    const bytes = encoder.encode(text)
    assert(terminal.write(bytes) === bytes.length, "The terminal took only a part of the input")
  })
  const drained = terminal.output.pipeTo(
    new WritableStream<Uint8Array>({ write: (bytes) => reader.read(bytes) }),
  )
  const command = runtime.spawn("/usr/bin/sdiff", SESSION_ARGS, {
    cwd: FOLDER,
    env: SESSION_ENVIRONMENT,
    terminal,
    deadlineMs: DEADLINE_MS,
  })
  const { exit } = await command.result.finally(() => terminal.close())
  await drained
  assert(exit, "sdiff did not exit")
  const out = await filesystem.readFile(`${FOLDER}/out`)
  assert(out, "sdiff wrote no file")
  return {
    name: item.name,
    exit: exit.kind === "signaled" ? { signal: exit.code } : { status: exit.code },
    screen: await sessionText(reader.shown),
    out: await sessionText([out]),
  }
}

export async function interactiveMerge(session: FamilyAcceptanceSession) {
  await session.filesystem.mkdirp(FOLDER)
  assert(sessions.length === recording.length, "Record the sessions again")
  const different: string[] = []
  for (const [index, item] of sessions.entries()) {
    const actual = JSON.stringify(await play(session, item))
    const expected = JSON.stringify(recording[index])
    if (actual !== expected) different.push(`Waffle: ${actual}\nLinux:  ${expected}`)
  }
  assert(
    !different.length,
    `${different.length} sessions differ from Linux\n${different.join("\n")}`,
  )
}
