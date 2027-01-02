import { SignIn, type SignInOptions, type SignInState } from "./sign-in.ts"

const MARKUP = `  <section class="signin" id="browserway" aria-label="Sign in" hidden>
    <p>1. <a id="link" target="_blank" rel="noopener">Open the sign-in page</a> <button id="copylink">Copy link</button></p>
    <p>2. After you sign in, the browser shows a page that didn't load, at 127.0.0.1. That is expected. Copy its address.</p>
    <form id="back"><label for="pasted">3. Paste the address of the page that didn't load:</label>
      <span><input id="pasted" type="text" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go"> <button>Finish</button></span></form>
    <p>It goes only to Codex in this page. <button id="usecode">Use a code instead</button></p>
  </section>
  <section class="signin" id="codeway" aria-label="Sign in with a code" hidden>
    <p>1. Open <a id="address" target="_blank" rel="noopener"></a> <button id="copyaddress">Copy address</button></p>
    <p>2. Type this code there: <strong id="code"></strong> <button id="copycode">Copy code</button></p>
  </section>
`
const COPIED_MS = 1500
export interface SignInViewOptions extends SignInOptions {
  idPrefix?: string
  onSensitive?(sensitive: boolean): void
  hideKeyboard?(): void
}

/** Mount in an empty container. dispose removes the controls and the listener for this run. */
export function mountSignIn(container: HTMLElement, options: SignInViewOptions) {
  const root = container.ownerDocument.createElement("div")
  root.innerHTML = MARKUP
  const ids = new Map<string, HTMLElement>()
  const prefix = options.idPrefix ?? crypto.randomUUID() + "-"
  for (const node of root.querySelectorAll<HTMLElement>("[id]")) {
    ids.set(node.id, node)
    node.id = prefix + node.id
  }
  root.querySelector("label")!.htmlFor = prefix + "pasted"
  const element = <T extends HTMLElement = HTMLElement>(id: string) => ids.get(id) as T
  const anchor = (id: string) => element<HTMLAnchorElement>(id)
  const field = element<HTMLInputElement>("pasted")
  const controller = new AbortController(),
    { signal } = controller
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
  let visible = false
  function render({ link, device, sensitive }: SignInState) {
    if (link) anchor("link").href = link
    else {
      anchor("link").removeAttribute("href")
      field.value = ""
    }
    element("browserway").hidden = !link
    if (device) anchor("address").href = device.address
    else anchor("address").removeAttribute("href")
    anchor("address").textContent = device?.address ?? ""
    element("code").textContent = device?.code ?? ""
    element("codeway").hidden = !device
    options.onSensitive?.(sensitive)
    if (!visible && (link || device)) options.hideKeyboard?.()
    visible = Boolean(link ?? device)
  }
  const session = new SignIn(options, render)
  function failure() {
    if (!signal.aborted) options.say("Could not finish signing in. Try again.")
  }
  function take(text: string) {
    field.value = ""
    if (text.trim()) void session.finish(text).catch(failure)
  }
  field.addEventListener(
    "paste",
    (event) => {
      event.preventDefault()
      event.stopPropagation()
      take(event.clipboardData?.getData("text/plain") ?? "")
    },
    { signal },
  )
  element("back").addEventListener(
    "submit",
    (event) => {
      event.preventDefault()
      take(field.value)
    },
    { signal },
  )
  element("usecode").addEventListener("click", () => void session.useCode().catch(failure), {
    signal,
  })
  function copyButton(id: string, from: () => string) {
    const button = element(id),
      label = button.textContent
    const copy = async () => {
      const text = from()
      if (!text) return
      let copied = false
      try {
        await container.ownerDocument.defaultView!.navigator.clipboard.writeText(text)
        copied = true
      } catch {}
      if (signal.aborted) return
      clearTimeout(timers.get(button))
      button.textContent = copied ? "Copied" : "Not allowed"
      timers.set(
        button,
        setTimeout(() => {
          button.textContent = label
        }, COPIED_MS),
      )
    }
    button.addEventListener("click", () => void copy(), { signal })
  }
  copyButton("copylink", () => anchor("link").href)
  copyButton("copyaddress", () => anchor("address").href)
  copyButton("copycode", () => element("code").textContent ?? "")
  container.append(root)
  return {
    runs: (pid: number | undefined) => session.runs(pid),
    wrote: (bytes: Uint8Array) => session.wrote(bytes),
    look: () => session.look(),
    dispose() {
      controller.abort()
      for (const timer of timers.values()) clearTimeout(timer)
      root.remove()
      session.dispose()
    },
  }
}
