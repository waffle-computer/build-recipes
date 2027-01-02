import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { createRuntime } from "@waffle-os/runtime"
import {
  defineProgramPackage,
  type PackageProgram,
  type PreparedReceipt,
} from "@waffle-os/runtime/programs"
import {
  codexCommands,
  codexPrograms,
  codexEnvironment,
  codexAccount,
  installSettings,
  mountSignIn,
} from "../../index.ts"
import { ISSUER, service } from "./service.ts"

const params = new URLSearchParams(location.search)
const shell = params.has("shell")
const sides = document.querySelectorAll("section")
const encoder = new TextEncoder()
const mark = (step: string) => {
  document.body.dataset.step = step
}
const at = (file: string) => new URL("/" + file, location.href)
const receipt = async (file: string): Promise<PreparedReceipt> =>
  (await fetch(at(file + ".json"))).json()
const wait = async (test: () => boolean) => {
  while (!test()) await new Promise((done) => setTimeout(done, 100))
}
const SIGINT = 2
const KEY = { ENTER: "\r", INTERRUPT: "\x03" } as const
const size = { cols: 82, rows: 30 }
async function test() {
  mark("setup")
  const pair = codexPrograms({
    codex: { wasm: at("codex.wasm"), prepared: await receipt("codex") },
    helper: { wasm: at("helper.wasm"), prepared: await receipt("helper") },
  })
  const prepared = await receipt("bash")
  const bash: PackageProgram = {
    path: "/usr/bin/bash",
    aliases: ["/bin/bash"],
    wasm: at("bash.wasm"),
    prepared: prepared
      ? {
          ...prepared,
          copies: ["bash.fork.wasm", "bash.fork-rest.wasm"].map((file) => at(file).href),
        }
      : undefined,
  }
  const runtime = createRuntime({
    onError: () => {
      document.body.dataset.failed = "runtime"
    },
    programs: {
      onDemand: [
        defineProgramPackage({ name: "pair", programs: ([bash] as PackageProgram[]).concat(pair) }),
      ],
    },
  })
  const fs = runtime.filesystem
  await runtime.programs.ready
  const network = await runtime.network()
  const config = await (await fetch(at("config.toml"))).text()
  await fs.mkdirp("/etc")
  await fs.writeFile("/etc/hosts", "127.0.0.1 localhost\n192.0.2.1 model.test\n")
  await installSettings(fs, {
    config,
    certificates: await (await fetch(at("certificates.txt"))).text(),
  })
  async function sample(step: string, expected: number = 0) {
    const names: string[] = []
    for (let pid = 1; pid < 192; pid++) {
      const info = await fs.readText("/proc/" + pid + "/status").catch(() => undefined)
      const name = /^Name:\s*(\S+)/m.exec(info ?? "")?.[1]
      if (name && Number(/^Tgid:\s*(\d+)/m.exec(info ?? "")?.[1]) === pid) names.push(name)
    }
    const count = names.filter((n) => n === "codex").length
    if (count !== expected || (expected === 0 && names.length !== 0))
      throw new Error("Unexpected guest process count")
    document.body.dataset.codex = String(count)
    document.body.dataset.processes = String(names.length)
    document.body.dataset.reserved = String(runtime.sharedMemory.snapshot().reservedBytes)
    mark(step)
    await wait(() => document.body.dataset.next === step)
  }
  const fixture = service()
  async function launch(side: number, login = false, resume = false) {
    const home = "/users/" + (login ? "one" : "two"),
      cwd = home + "/project"
    const options = { home, env: { CODEX_APP_SERVER_LOGIN_ISSUER: ISSUER } }
    const account = codexAccount(fs, home)
    await fs.mkdirp(cwd)
    if (!resume && (side === 0 || login)) {
      await account.prepare()
      const provider = login
        ? `chatgpt_base_url="${ISSUER}/backend-api/"\nopenai_base_url="${ISSUER}/v1"`
        : `model_provider="mock"\n[model_providers.mock]\nname="mock"\nbase_url="${ISSUER}/v1"\nwire_api="responses"`
      await fs.writeFile(
        home + "/.codex/config.toml",
        `model="gpt-6.3-astra"\n${provider}\n[projects."${cwd}"]\ntrust_level="trusted"\n[features]\nplugins=false\n[analytics]\nenabled=false\n`,
      )
    }
    const host = sides[side]
    const screen = new Terminal({ ...size, fontSize: 11 })
    const terminal = runtime.openTerminal(size)
    screen.open(host)
    function shown() {
      const active = screen.buffer.active
      return Array.from({ length: size.rows }, (_, row) =>
        active.getLine(active.viewportY + row)?.translateToString(true),
      ).join("\n")
    }
    const press = (text: string) => {
      terminal.write(encoder.encode(text))
    }
    const sign = mountSignIn(host, {
      network,
      screen: shown,
      press,
      issuer: ISSUER,
      say: (message) => {
        document.querySelector("output")!.textContent = message
      },
    })
    const keys = screen.onData(press)
    const drained = terminal.output.pipeTo(
      new WritableStream({
        write: (bytes: Uint8Array) =>
          new Promise<void>((done) => {
            sign.wrote(bytes)
            screen.write(bytes, () => {
              sign.look()
              done()
            })
          }),
      }),
    )
    const commands = codexCommands(options)
    const direct = resume ? commands.resume() : commands.start()
    const cmd = shell
      ? { path: bash.path, args: ["--noprofile", "--norc", "-i"], env: codexEnvironment(options) }
      : direct
    const run = runtime.spawn(cmd.path, cmd.args, {
      env: cmd.env,
      cwd,
      terminal,
      networkEgress: fixture.egress,
    })
    const pid = await run.pid
    if (pid === undefined) throw new Error("Missing process ID")
    sign.runs(shell ? { job: pid } : { pid })
    let exited = false
    void run.result.then(
      () => {
        exited = true
      },
      () => {
        document.body.dataset.failed = "yes"
      },
    )
    if (shell) {
      mark("bash")
      await wait(() => /bash-.*[$#]/.test(shown()))
      mark("shell-launch")
      press((resume ? "codex resume --last" : "codex") + KEY.ENTER)
    }
    const until = (word: string) => wait(() => shown().includes(word))
    async function stop() {
      mark("interrupt")
      press(KEY.INTERRUPT)
      await new Promise((done) => setTimeout(done, 550))
      if (!exited && !/bash-.*[$#]\s*$/.test(shown().trim())) press(KEY.INTERRUPT)
      if (shell) {
        await wait(() => exited || /bash-.*[$#]\s*$/.test(shown().trim()))
        if (!exited) press("exit 0" + KEY.ENTER)
      }
      const { exit } = await run.result
      // At the post-login prompt Ctrl+C can end the process by signal.
      const interrupted = exit?.kind === "signaled" && exit.code === SIGINT
      document.body.dataset.termination = exit ? exit.kind + " " + exit.code : "stopped"
      if (exit?.kind !== "exited" && !interrupted) throw new Error("Unexpected termination")
      await terminal.closeAndDrain()
      await drained
      keys.dispose()
      const field = host.querySelector("input")
      sign.dispose()
      if (!field || host.contains(field) || field.value || host.querySelector("a[href]"))
        throw new Error("Sign-in controls survived disposal")
      const paste = new Event("paste", { bubbles: true, cancelable: true })
      if (!field.dispatchEvent(paste)) throw new Error("A paste listener survived disposal")
      screen.dispose()
    }
    return { until, press, stop, account }
  }
  await sample("base")
  mark("first")
  const first = await launch(0)
  await first.until("Ask Codex")
  await sample("single", 1)
  const second = await launch(1, true)
  await second.until("Sign in with ChatGPT")
  second.press("1")
  mark("login")
  await second.until("Signed in with your ChatGPT account")
  if (!(await second.account.hasLogin()) || (await first.account.hasLogin())) throw new Error()
  await sample("pair", 2)
  await second.stop()
  mark("script")
  first.press("Calculate")
  await first.until("Calculate")
  await new Promise((done) => setTimeout(done, 500))
  first.press(KEY.ENTER)
  await first.until("Finished exercise.")
  if (!fixture.ran()) throw new Error()
  mark("exit")
  await first.stop()
  mark("resume")
  const resumed = await launch(0, false, true)
  await resumed.until("Finished exercise.")
  await sample("resumed", 1)
  await resumed.stop()
  await sample("ended")
  await runtime.dispose()
  mark("done")
}
void test().catch(() => {
  document.body.dataset.failed = "yes"
})
