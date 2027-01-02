import type { RuntimeNetworkListener, RuntimeNetworkListenerRoute } from "@waffle-os/runtime"
import { expect, test } from "bun:test"
import {
  browserLink,
  deviceCode,
  hasSignIn,
  passOn as pass,
  pathBack,
} from "../sign-in-protocol.ts"
import { SignIn, type SignInState, type SignInOptions } from "../sign-in.ts"

const ISSUER = "https://auth.openai.com",
  PORT = 1455,
  BACK = "/auth/callback",
  QUERY = "?code=SECRET-1&state=SECRET-2"
const authorize = (more = "", port = PORT, issuer = ISSUER) =>
  `${issuer}/oauth/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}${BACK}`)}${more}`
const bytes = (text: string) => new TextEncoder().encode(text)
const link = (address: string, end = "\u0007") =>
  `\u001b[4m\u001b]8;;${address}${end}h\u001b]8;;${end}\u001b[0m`

test("only the address that Codex waits for gets through", () => {
  for (const right of [
    `http://127.0.0.1:1455${BACK}${QUERY}`,
    `http://localhost:1455${BACK}${QUERY}`,
    `127.0.0.1:1455${BACK}${QUERY}`,
    ` \n${`HTTP://127.0.0.1:1455${BACK}${QUERY}`}#part\n`,
  ])
    expect(pathBack(right, PORT, BACK)).toBe(BACK + QUERY)
  const wrong = [
    "",
    "hello",
    `https://127.0.0.1:1455${BACK}${QUERY}`,
    `http://127.0.0.1:1457${BACK}${QUERY}`,
    `http://127.0.0.1${BACK}${QUERY}`,
    `http://127.0.0.1:1455/success${QUERY}`,
    `http://127.0.0.1:1455${BACK}/more${QUERY}`,
    `http://127.0.0.1:1455/auth/../cancel`,
    `http://example.com:1455${BACK}${QUERY}`,
    `http://127.0.0.1.example.com:1455${BACK}${QUERY}`,
    `http://127.0.0.1:1455@example.com${BACK}`,
    `http://a:b@127.0.0.1:1455${BACK}${QUERY}`,
    `http://0.0.0.0:1455${BACK}`,
    `file:///${BACK}`,
    `javascript:alert(1)`,
  ]
  for (const one of wrong) expect([one, pathBack(one, PORT, BACK)]).toEqual([one, undefined])
})
test("the last sign-in link leads back to an allowed port", () => {
  for (const end of ["\u0007", "\u001b\\"])
    expect(
      browserLink(
        link(authorize("&state=1"), end) +
          link(authorize("&state=2"), end).repeat(3) +
          link("https://example.com/", end),
        ISSUER,
      ),
    ).toEqual({ address: authorize("&state=2"), port: PORT })
  for (const raw of [
    link(authorize("", 1456)),
    link(authorize("", PORT, "https://example.com")),
    link(authorize("", PORT, "http://auth.openai.com")),
    authorize(),
    link(authorize()).slice(0, 60),
  ])
    expect(browserLink(raw, ISSUER)).toBeUndefined()
})
const over = new AbortController().signal,
  passOn = (route: Parameters<typeof pass>[0], port: number, target: string) =>
    pass(route, port, target, over)
const screen = (address: string, code: string) =>
  `  Sign in\n\n  1. Open this link\n\n  ${address}\n\n  2. Enter this code\n\n  ${code}\n\n  Press Esc`
test("a code counts only below the right address", () => {
  const address = `${ISSUER}/codex/device`
  expect(deviceCode(screen(address, "TEST-12345"), address)).toBe("TEST-12345")
  for (const text of [
    screen("https://example.com/codex/device", "TEST-12345"),
    screen(`${address}/more`, "TEST-12345"),
    screen(address, "see TEST-12345"),
    `TEST-12345\n${address}`,
  ])
    expect(deviceCode(text, address)).toBeUndefined()
})
test("address and code can go over several rows, and only this prompt counts", () => {
  const address = `${ISSUER}/codex/device`,
    narrow = screen(`${address.slice(0, 20)}   \n${address.slice(20)}`, "TEST-\n12345").replace(
      "2. Enter this",
      "2. Enter\nthis",
    )
  expect(deviceCode(narrow, address)).toBe("TEST-12345")
  expect(deviceCode(narrow.replaceAll("\n", " \r\n"), address)).toBe("TEST-12345")
  expect(
    deviceCode(`${screen(address, "OLD1-12345")}\n\n${screen(address, "NEW1-12345")}`, address),
  ).toBe("NEW1-12345")
  expect(
    deviceCode(
      `  ${address}\n\n  Requesting a code\n\n  Press Esc to cancel\n\n  LATE-12345`,
      address,
    ),
  ).toBeUndefined()
})
test("the screen has a sign-in on it, also over several lines", () => {
  for (const text of [
    screen(`${ISSUER}/codex/device`, ""),
    "x\n  TEST-12345\n",
    `  ${ISSUER}/oau\n  th/authorize?resp`,
  ])
    expect(hasSignIn(text, ISSUER)).toBe(true)
  for (const text of ["", "Ask Codex\n  gpt-5.5 TEST-12345 in a line", "https://auth.openai.com"])
    expect(hasSignIn(text, ISSUER)).toBe(false)
})

type Answer = { status: number; location?: string } | "silence" | "gone"
function codex(answers: Answer[]) {
  const asked: string[] = []
  const request: RuntimeNetworkListenerRoute["request"] = (one, sink, options) => {
    asked.push(`${one.method} ${one.target} ${options?.host}`)
    const answer = answers.shift()!
    if (answer === "gone") return false
    queueMicrotask(() => {
      if (answer === "silence") return sink.error("closed SECRET-1")
      sink.head({
        status: answer.status,
        statusText: "",
        headers: answer.location ? [["Location", answer.location]] : [],
      })
      void sink.data(new Uint8Array())
      sink.end()
    })
    return true
  }
  return { asked, route: { request } }
}
test("the second page is asked for too, and nothing else is followed", async () => {
  const good = codex([
    { status: 302, location: `http://127.0.0.1:1455/success?id_token=SECRET-3` },
    { status: 200 },
  ])
  expect(await passOn(good.route, PORT, BACK + QUERY)).toBe(
    "Codex has the sign-in. Go on in the terminal.",
  )
  expect(good.asked).toEqual([
    `GET ${BACK}${QUERY} 127.0.0.1:1455`,
    "GET /success?id_token=SECRET-3 127.0.0.1:1455",
  ])
  const elsewhere = codex([
    { status: 302, location: "https://example.com/success?id_token=SECRET-3" },
  ])
  expect(await passOn(elsewhere.route, PORT, BACK + QUERY)).toBe(
    "The sign-in didn't work. Codex says more in the terminal.",
  )
  expect(elsewhere.asked).toHaveLength(1)
  for (const status of [409, 500, 404])
    expect(
      await passOn(
        codex([{ status: 302, location: `http://127.0.0.1:1455/success` }, { status }]).route,
        PORT,
        BACK + QUERY,
      ),
    ).toContain("didn't work")
})
test("what goes wrong is said without the address", async () => {
  expect(await passOn(codex([{ status: 400 }]).route, PORT, BACK + QUERY)).toContain("another try")
  expect(await passOn(codex([{ status: 200 }]).route, PORT, BACK + QUERY)).toContain("didn't work")
  for (const answer of ["silence", "gone"] as const)
    expect(await passOn(codex([answer]).route, PORT, BACK + QUERY).catch(String)).toBe(
      "Error: no answer",
    )
})

function stage() {
  const listeners: RuntimeNetworkListener[] = [],
    asked: number[] = [],
    waiting: (() => void)[] = []
  const observers = new Set<() => void>()
  function changed() {
    for (const observe of observers) observe()
  }
  const network: SignInOptions["network"] = {
    getListenerSnapshot: () => listeners,
    subscribeListeners: (then: () => void) => {
      observers.add(then)
      return () => observers.delete(then)
    },
    resolveListener: (handle) =>
      listeners.some(({ route }) => route.generation === handle.generation)
        ? {
            connect: () => null,
            request: (_, sink) => {
              asked.push(handle.generation)
              waiting.push(() => {
                sink.head({ status: 400, statusText: "", headers: [] })
                sink.end()
              })
              return true
            },
          }
        : undefined,
  }
  function terminal() {
    let state: SignInState = { sensitive: false }
    const said: string[] = []
    const signIn = new SignIn(
      {
        network,
        issuer: ISSUER,
        say: (text) => said.push(text),
        press: async () => {},
        screen: () => "",
      },
      (next) => {
        state = next
      },
    )
    const paste = (nonce = "1", port = PORT) =>
      signIn.finish(`127.0.0.1:${port}${BACK}?code=fixture&state=${nonce}`)
    function write(nonce: string, port = PORT) {
      signIn.wrote(bytes(link(authorize("&state=" + nonce, port))))
      signIn.look()
    }
    return { view: () => state, said, signIn, paste, write }
  }
  const listen = (pid: number, generation: number, job = pid, port = PORT) => {
    const previous = listeners.findIndex((one) => one.route.port === port)
    listeners.splice(previous < 0 ? listeners.length : previous, 1, {
      address: "127.0.0.1",
      family: "IPv4",
      owner: { kind: "process", pid, job },
      route: { runtimeId: "r", port, generation },
    })
    changed()
  }
  return {
    ...terminal(),
    terminal,
    asked,
    waiting,
    listen,
    closed: () => {
      listeners.length = 0
      changed()
    },
  }
}

test("the box belongs to one binding of this run's Codex", async () => {
  const { view, said, asked, waiting, signIn, listen, paste, closed } = stage(),
    write = (state: string) => {
      signIn.wrote(bytes(link(authorize(state))))
      signIn.look()
    }
  signIn.runs({ job: 7 })
  listen(8, 1)
  write("&state=1")
  expect(!view().link).toBe(true)
  void paste()
  expect(said.at(-1)).toContain("isn't waiting")
  expect(asked).toEqual([])
  listen(7, 2)
  expect(view().link ?? "").toBe(authorize("&state=1"))
  expect(!view().link).toBe(false)
  listen(7, 3)
  expect(!view().link).toBe(true)
  write("&state=2")
  expect(view().link ?? "").toBe(authorize("&state=2"))
  const first = paste("2")
  expect(asked).toEqual([3])
  closed()
  listen(7, 4)
  closed()
  const before = said.length
  waiting[0]!()
  await first
  expect(said).toHaveLength(before)
  listen(7, 5)
  expect(!view().link).toBe(true)
  expect(view().link ?? "").toBe("")
  write("&state=3")
  const second = paste("3")
  closed()
  waiting[1]!()
  await second
  expect(said.at(-1)).toContain("another try")
})
test("an answer that comes after the end is not said", async () => {
  const { view, said, waiting, signIn, listen, paste } = stage()
  signIn.runs({ job: 7 })
  listen(7, 1)
  signIn.wrote(bytes(link(authorize("&state=1"))))
  signIn.look()
  const late = paste()
  signIn.dispose()
  const before = said.length
  waiting[0]!()
  void paste()
  await late
  expect(said).toHaveLength(before)
  expect([view().link ?? "", !view().link]).toEqual(["", true])
})

test("a child of the shell owns this job's sign-in, even with a different PID", () => {
  const { listen, signIn, view } = stage()
  signIn.runs({ job: 5 })
  signIn.wrote(bytes(link(authorize("&state=1"))))
  listen(5, 1, 4)
  expect(view().link).toBeUndefined()
  listen(6, 2, 5)
  expect(Boolean(view().link)).toBe(true)
  signIn.dispose()
})

test("a reused port never receives the previous callback", async () => {
  const { listen, signIn, view, asked, said, paste } = stage()
  signIn.runs({ job: 5 })
  listen(5, 1)
  signIn.wrote(bytes(link(authorize("&state=old"))))
  signIn.look()
  listen(5, 2)
  void paste("old")
  expect(asked).toEqual([])
  signIn.wrote(bytes(link(authorize("&state=new"))))
  signIn.look()
  expect(Boolean(view().link)).toBe(true)
  for (const nonce of ["old", "", "new&state=old", "old&state=new"]) {
    void paste(nonce)
    expect(asked).toEqual([])
    expect(said.at(-1)).toContain("another try")
  }
  void paste("new")
  expect(asked).toEqual([2])
  signIn.dispose()
})

test("the latest link chooses between two listeners in the same shell", async () => {
  const { listen, signIn, view, asked, waiting } = stage()
  signIn.runs({ job: 5 })
  listen(6, 1, 5)
  listen(7, 2, 5, 1457)
  signIn.wrote(bytes(link(authorize("&state=earlier")) + link(authorize("&state=later", 1457))))
  signIn.look()
  expect(view().link).toBe(authorize("&state=later", 1457))
  const answer = signIn.finish(`127.0.0.1:1457${BACK}?code=fixture&state=later`)
  expect(asked).toEqual([2])
  waiting[0]!()
  await answer
  signIn.wrote(bytes(link(authorize("&state=last"))))
  signIn.look()
  expect(view().link).toBe(authorize("&state=last"))
  signIn.dispose()
})

test("two terminals in one job see only their own process and answer", async () => {
  const first = stage()
  const second = first.terminal()
  first.signIn.runs({ pid: 5 })
  second.signIn.runs({ pid: 7 })
  first.listen(5, 1, 5)
  first.listen(7, 2, 5, 1457)

  first.write("other", 1457)
  second.write("other")
  expect(first.view().link).toBeUndefined()
  expect(second.view().link).toBeUndefined()
  await first.paste("other", 1457)
  await second.paste("other")
  expect(first.asked).toEqual([])

  first.write("one")
  second.write("two", 1457)
  expect(first.view().link).toBe(authorize("&state=one"))
  expect(second.view().link).toBe(authorize("&state=two", 1457))
  const one = first.paste("one")
  const two = second.paste("two", 1457)
  expect(first.asked).toEqual([1, 2])
  const before = first.said.length
  first.waiting[1]!()
  await two
  expect(second.said.at(-1)).toContain("another try")
  expect(first.said).toHaveLength(before)

  first.signIn.runs(undefined)
  first.listen(8, 3, 5)
  first.waiting[0]!()
  await one
  expect(first.said).toHaveLength(before)
  expect(first.view().link).toBeUndefined()
  expect(second.view().link).toBe(authorize("&state=two", 1457))
  first.signIn.runs({ pid: 8 })
  expect(first.view().link).toBeUndefined()
  first.write("three")
  const three = first.paste("three")
  expect(first.asked).toEqual([1, 2, 3])
  first.waiting[2]!()
  await three
  first.signIn.dispose()
  second.signIn.dispose()
})

test("changing the foreground PID forgets the link and any pending answer", async () => {
  const { signIn, listen, view, write, paste, asked, waiting, said } = stage()
  signIn.runs({ pid: 6 })
  listen(6, 1, 5)
  write("one")
  signIn.runs({ pid: 6 })
  expect(view().link).toBeDefined()
  const pending = paste("one")
  const before = said.length
  signIn.runs({ pid: 7 })
  expect(view().link).toBeUndefined()
  listen(7, 2, 5)
  expect(view().link).toBeUndefined()
  waiting[0]!()
  await pending
  expect(said).toHaveLength(before)
  await paste("one")
  expect(asked).toEqual([1])
  write("two")
  expect(view().link).toBe(authorize("&state=two"))
  signIn.dispose()
})

test("sign-in requires exactly one process or job ID", () => {
  const { signIn } = stage()
  for (const invalid of [
    5,
    null,
    {},
    { job: 5, pid: 5 },
    { pid: undefined },
    { job: "5" },
    { pid: 5, extra: true },
  ]) {
    expect(() => signIn.runs(invalid as never)).toThrow(TypeError)
  }
  signIn.dispose()
})

test("a link written before the listener appears belongs to the old PID", () => {
  const { signIn, write, listen, view } = stage()
  signIn.runs({ pid: 6 })
  write("one")
  signIn.runs({ pid: 7 })
  listen(7, 1, 5)
  expect(view().link).toBeUndefined()
  write("two")
  expect(view().link).toBe(authorize("&state=two"))
  signIn.runs(undefined)
  expect(view().link).toBeUndefined()
  signIn.runs({ pid: 7 })
  expect(view().link).toBeUndefined()
  signIn.dispose()
})
