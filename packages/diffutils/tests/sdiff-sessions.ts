import { textOf } from "../../../tools/acceptance/linux-cases.ts"

/** Merges in a terminal with `sdiff -o out a b`. `record-sdiff-sessions.ts` plays them on Linux. */
export interface SdiffSession {
  readonly name: string
  readonly a: string
  readonly b: string
  readonly editor: string
  /** What is typed once the terminal shows a text, one after the other. */
  readonly steps: readonly (readonly [shown: string, typed: string])[]
}

export interface RecordedSession {
  readonly name: string
  /** The exit status, or the number of the signal that ended the program. */
  readonly exit: { readonly status: number } | { readonly signal: number }
  readonly screen: string
  readonly out: string
}

export const SESSION_ARGS = ["-w", "60", "-o", "out", "a", "b"] as const
export const TERMINAL_SIZE = { cols: 80, rows: 24 } as const
export const SESSION_ENVIRONMENT = {
  LC_ALL: "C",
  PATH: "/usr/bin:/bin",
  TERM: "xterm",
  EDITOR: "./editor",
  TMPDIR: ".",
} as const

const PROMPT = "%"
const EDITING = "editing"
const CTRL_C = "\x03"
const CTRL_BACKSLASH = "\x1c"
const APPEND_LINE = 'printf "edited\\n" >> "$1"\n'
const appendingEditor = `#!/bin/sh\n${APPEND_LINE}`
/** Like many editors it stays when a key sends a signal, and then it waits for the next line. */
const waitingEditor = `#!/bin/sh\ntrap '' INT QUIT\necho ${EDITING}\nread line\n${APPEND_LINE}`

const answers = ["l", "1", "r", "2", "s\nl", "v\nr", "e", "el", "e1", "er", "e2", "eb", "ed", "q"]
const small = {
  a: "one\nleft\nthree\n",
  b: "one\nright\nthree\n",
  editor: appendingEditor,
}

/** So long that `diff` still writes to its full pipe while the editor runs. */
const LINES = 6000
const changedLines = [1, LINES / 2, LINES - 2]
const longText = (side: string) =>
  Array.from({ length: LINES }, (_, index) => {
    const text = `line ${index} that fills a good part of the width of the screen`
    return changedLines.includes(index) ? `${side} ${text}\n` : `${text}\n`
  }).join("")
const long = { a: longText("left"), b: longText("right"), editor: waitingEditor }

export const sessions: readonly SdiffSession[] = answers
  .map((answer): SdiffSession => ({
    ...small,
    name: `answer ${JSON.stringify(answer)}`,
    steps: answer.split("\n").map((line) => [PROMPT, `${line}\n`]),
  }))
  .concat([
    // sdiff looks for a signal after it has read white space.
    { ...small, name: "Ctrl-C at the prompt", steps: [[PROMPT, `${CTRL_C} \n`]] },
    {
      ...long,
      name: "Ctrl-C in the editor, then the rest of a long merge",
      steps: [
        [PROMPT, "e\n"],
        [EDITING, `${CTRL_C}\n`],
        [PROMPT, "r\n"],
        [PROMPT, "l\n"],
      ],
    },
    {
      ...long,
      name: "Ctrl-\\ in the editor of a long merge",
      steps: [
        [PROMPT, "e\n"],
        [EDITING, `${CTRL_BACKSLASH}\n`],
      ],
    },
  ])

/** Collects what the terminal shows, and types each step when its text is there. */
export function follow({ steps }: SdiffSession, type: (text: string) => void) {
  const shown: Uint8Array[] = []
  let next = 0
  let unread = ""
  return {
    shown,
    read(bytes: Uint8Array) {
      shown.push(bytes.slice())
      const step = steps[next]
      if (!step) return
      unread += textOf(bytes)
      const at = unread.indexOf(step[0])
      if (at < 0) {
        unread = unread.slice(-step[0].length)
        return
      }
      unread = ""
      next++
      type(step[1])
    },
  }
}

const LONGEST_TEXT = 1000

/** A long text is recorded as its length and hash. */
export async function sessionText(parts: readonly Uint8Array[]): Promise<string> {
  const bytes = new Uint8Array(await new Blob(parts.map((part) => part.slice())).arrayBuffer())
  if (bytes.length <= LONGEST_TEXT) return textOf(bytes)
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return `…${bytes.length} bytes, sha256 ${hash.toHex()}`
}
