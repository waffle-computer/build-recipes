import type { RuntimeNetworkListenerRoute } from "@waffle-os/runtime"
type Route = Pick<RuntimeNetworkListenerRoute, "request">
export const LOOPBACK = "127.0.0.1"
const HOSTS: readonly string[] = [LOOPBACK, "localhost"]
/** The two ports that Codex may use for this. */
export const PORTS: readonly number[] = [1455, 1457]
export const PATH = {
  AUTHORIZE: "/oauth/authorize",
  DEVICE: "/codex/device",
  CALLBACK: "/auth/callback",
  SUCCESS: "/success",
} as const
const STATUS = { OK: 200, FOUND: 302, BAD_REQUEST: 400 } as const
const ANSWER_MS = 60_000
export const KEY = { ESCAPE: "\u001b", SECOND_CHOICE: "2" } as const
/** Two keys that come together would be one key with Alt. */
export const KEY_GAP_MS = 500
/** The code is the second paragraph after the address. */
const CODE_BELOW = 2

export const KEPT_CHARACTERS = 8000
// oxlint-disable-next-line no-control-regex -- Match the actual terminal control bytes.
const LINK = /\u001b\]8;[^;]*;([^\u0007\u001b]+)(?:\u0007|\u001b\\)/g
const CODE = /^\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})\s*$/
export const SAID = {
  WRONG:
    "That isn't the address Codex waits for. It begins with http://127.0.0.1 and has /auth/callback in it. Copy it from the page that didn't load.",
  OTHER_TRY:
    "That address belongs to another try. Open the sign-in link here once more, and paste the address you get then.",
  REFUSED: "The sign-in didn't work. Codex says more in the terminal.",
  NO_ANSWER: "Codex didn't answer. Start the sign-in again in the terminal.",
  NOT_WAITING: "Codex isn't waiting for a sign-in any more. Start it again in the terminal.",
  PASSING: "Passing it to Codex.",
  DONE: "Codex has the sign-in. Go on in the terminal.",
} as const

/** Keep the port with the latest sign-in link. A shell may own both ports. */
export function browserLink(raw: string, issuer: string) {
  const links = Array.from(raw.matchAll(LINK), ([, address]) => address!)
  for (let i = links.length - 1; i >= 0; i--) {
    const address = links[i]!
    const url = URL.parse(address)
    if (url?.origin !== issuer || url.pathname !== PATH.AUTHORIZE) continue
    const redirect = url.searchParams.get("redirect_uri")
    const port = PORTS.find((one) => redirect === `http://${LOOPBACK}:${one}${PATH.CALLBACK}`)
    if (port !== undefined) return { address, port }
  }
}
/** The code of Codex' prompt: the address is a paragraph of its own, then comes one line of text, then the code. On a narrow screen each can go over several rows. */
export function deviceCode(screen: string, address: string): string | undefined {
  const paragraphs = screen.split(/\r?\n(?:[^\S\n]*\r?\n)+/).map((one) => one.replace(/\s+/g, "")),
    at = paragraphs.lastIndexOf(address)
  return at < 0 ? undefined : CODE.exec(paragraphs[at + CODE_BELOW] ?? "")?.[1]
}
/** Is there something on the screen that belongs to a sign-in? An address may go over several lines. */
export function hasSignIn(screen: string, issuer: string): boolean {
  const text = screen.replace(/\s+/g, "")
  return (
    [PATH.AUTHORIZE, PATH.DEVICE].some((path) => text.includes(issuer + path)) ||
    screen.split("\n").some((line) => CODE.test(line))
  )
}
/** Path and query, if the address leads to this port and path. Some browsers leave out http:// when one copies an address. */
export function pathBack(pasted: string, port: number, path: string): string | undefined {
  const text = pasted.trim(),
    url = URL.parse(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`)
  const isRight =
    url?.protocol === "http:" &&
    HOSTS.includes(url.hostname) &&
    url.port === String(port) &&
    url.pathname === path &&
    !url.username &&
    !url.password
  return isRight ? url.pathname + url.search : undefined
}
function ask(
  route: Route,
  port: number,
  target: string,
  over: AbortSignal,
): Promise<{ status: number; location: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; location: string }>()
  const answer = { status: 0, location: "" },
    signal = AbortSignal.any([over, AbortSignal.timeout(ANSWER_MS)]),
    fail = () => reject(new Error("no answer"))
  signal.addEventListener("abort", fail, { once: true })
  try {
    const isSent =
      !signal.aborted &&
      route.request(
        { method: "GET", target, headers: [], body: null },
        {
          head({ status, headers }) {
            answer.status = status
            answer.location = headers.find(([name]) => name.toLowerCase() === "location")?.[1] ?? ""
          },
          data() {},
          end: () => resolve(answer),
          error: fail,
        },
        { host: `${LOOPBACK}:${port}`, signal },
      )
    if (!isSent) fail()
  } catch {
    fail()
  }
  return promise.finally(() => signal.removeEventListener("abort", fail))
}
/** What a browser would do with the address. Codex counts the sign-in only once its second page has been asked for too. */
export async function passOn(
  route: Route,
  port: number,
  target: string,
  over: AbortSignal,
): Promise<string> {
  const first = await ask(route, port, target, over)
  if (first.status === STATUS.BAD_REQUEST) return SAID.OTHER_TRY
  const next =
    first.status === STATUS.FOUND ? pathBack(first.location, port, PATH.SUCCESS) : undefined
  if (!next) return SAID.REFUSED
  const second = await ask(route, port, next, over)
  return second.status === STATUS.OK ? SAID.DONE : SAID.REFUSED
}
