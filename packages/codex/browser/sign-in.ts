import type {
  RuntimeNetwork,
  RuntimeNetworkListener as Listener,
  RuntimeNetworkListenerHandle as Handle,
} from "@waffle-os/runtime"
import {
  browserLink,
  deviceCode,
  hasSignIn,
  passOn,
  pathBack,
  KEY,
  KEY_GAP_MS,
  KEPT_CHARACTERS,
  LOOPBACK,
  PATH,
  PORTS,
  SAID,
} from "./sign-in-protocol.ts"
export { hasSignIn }
export const DEFAULT_ISSUER = "https://auth.openai.com"

export interface SignInState {
  readonly link?: string
  readonly device?: { readonly address: string; readonly code: string }
  readonly sensitive: boolean
}
export interface SignInOptions {
  network: Pick<RuntimeNetwork, "getListenerSnapshot" | "subscribeListeners" | "resolveListener">
  issuer?: string
  say(message: string): void
  press(keys: string): void | Promise<unknown>
  screen(): string
}
/** Only the view receives the link and code. Do not log them. */
export type SignInView = (state: SignInState) => void

/** From the start of one run of Codex to its end. */
export class SignIn {
  #raw = ""
  private job: number | undefined
  /** Where Codex listens now. The link in the box belongs to it, and so does what somebody pastes. */
  private bound: Handle | undefined
  #link = ""
  /** The last of them, also when Codex doesn't listen any more. */
  private latest: Handle | undefined
  /** The links of bindings that are gone. They stay among the links that Codex wrote. */
  readonly #spent = new Set<string>()
  private readonly over = new AbortController()
  private readonly decoder = new TextDecoder()
  private readonly leave: () => void

  constructor(
    private readonly options: SignInOptions,
    private readonly render: SignInView,
  ) {
    this.leave = options.network.subscribeListeners(() => this.look())
  }
  /** Pass the first PID from runtime.spawn, even if a shell starts Codex. */
  runs(pid: number | undefined): void {
    this.job = pid
    this.look()
  }
  wrote(bytes: Uint8Array): void {
    if (this.over.signal.aborted) return
    this.#raw = (this.#raw + this.decoder.decode(bytes, { stream: true })).slice(-KEPT_CHARACTERS)
  }
  /** After each change of the screen or of the listeners. */
  look(): void {
    if (this.over.signal.aborted) return
    const { issuer = DEFAULT_ISSUER } = this.options
    this.bind(this.listener()?.route)
    const link = this.bound && browserLink(this.#raw, issuer, this.bound.port)
    if (link && !this.#spent.has(link)) this.#link = link
    const address = issuer + PATH.DEVICE,
      screen = this.options.screen(),
      code = deviceCode(screen, address)
    this.render({
      link: this.#link || undefined,
      device: code ? { address, code } : undefined,
      sensitive: Boolean(this.#link) || hasSignIn(screen, issuer),
    })
  }
  private bind(now: Handle | undefined): void {
    if (
      this.bound?.runtimeId === now?.runtimeId &&
      this.bound?.port === now?.port &&
      this.bound?.generation === now?.generation
    )
      return
    this.#spent.add(this.#link)
    this.#link = ""
    this.bound = now
    this.latest = now ?? this.latest
  }
  dispose(): void {
    if (this.over.signal.aborted) return
    this.over.abort()
    this.leave()
    this.#raw = this.#link = ""
    this.#spent.clear()
    this.latest = this.bound = undefined
    this.render({
      sensitive: hasSignIn(this.options.screen(), this.options.issuer ?? DEFAULT_ISSUER),
    })
  }
  private listener(): Listener | undefined {
    return this.options.network
      .getListenerSnapshot()
      .find(
        ({ address, owner, route }) =>
          owner.kind === "process" &&
          this.job !== undefined &&
          owner.job === this.job &&
          address === LOOPBACK &&
          PORTS.includes(route.port),
      )
  }
  async finish(pasted: string): Promise<void> {
    const {
        bound,
        over: { signal },
      } = this,
      route = bound && this.options.network.resolveListener(bound)
    if (signal.aborted) return
    if (!route || !this.#link) return this.options.say(SAID.NOT_WAITING)
    const target = pathBack(pasted, bound.port, PATH.CALLBACK)
    if (!target) return this.options.say(SAID.WRONG)
    // The same port can already belong to another attempt.
    const expected = new URL(this.#link).searchParams.getAll("state")
    const received = new URL(target, this.#link).searchParams.getAll("state")
    if (
      expected.length !== 1 ||
      !expected[0] ||
      received.length !== 1 ||
      received[0] !== expected[0]
    ) {
      return this.options.say(SAID.OTHER_TRY)
    }
    this.options.say(SAID.PASSING)
    const said = await passOn(route, bound.port, target, signal).catch(() => SAID.NO_ANSWER)
    // Codex stops listening after a sign-in. Another binding is another try, and this answer isn't about that one.
    if (!signal.aborted && this.latest === bound) this.options.say(said)
  }
  async useCode(): Promise<void> {
    if (this.over.signal.aborted) return
    await this.options.press(KEY.ESCAPE)
    await new Promise((next) => setTimeout(next, KEY_GAP_MS))
    if (this.over.signal.aborted) return
    await this.options.press(KEY.SECOND_CHOICE)
  }
}
