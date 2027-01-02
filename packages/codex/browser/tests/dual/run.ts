import { rootCertificates } from "node:tls"
import { build, preview } from "vite"
import { waffle } from "@waffle-os/runtime/vite"
import { chromium, webkit, type Page } from "playwright"
import { readFileSync, mkdtempSync, copyFileSync, rmSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"

const root = import.meta.dirname
const outDir = mkdtempSync(join(tmpdir(), "codex-pair-"))
const engine = process.env.BROWSER_NAME === "webkit" ? webkit : chromium
const cli = process.env.CODEX!
const helper = process.env.HELPER!
const bash = process.env.BASH_WASM!
function stage() {
  writeFileSync(join(outDir, "certificates.txt"), rootCertificates.join("\n"))
  for (const [name, path] of [
    ["codex", cli],
    ["helper", helper],
  ]) {
    copyFileSync(path, join(outDir, name + ".wasm"))
    copyFileSync(path + ".json", join(outDir, name + ".json"))
  }
  copyFileSync(bash, join(outDir, "bash.wasm"))
  const receipt = process.env.BASH_RECEIPT
  if (receipt) {
    copyFileSync(receipt, join(outDir, "bash.json"))
    for (const file of ["bash.fork.wasm", "bash.fork-rest.wasm"])
      copyFileSync(join(dirname(bash), file), join(outDir, file))
  } else writeFileSync(join(outDir, "bash.json"), "null")
  copyFileSync(join(root, "../../../config/config.toml"), join(outDir, "config.toml"))
}
async function login(page: Page) {
  await page.waitForSelector("section a[href*='authorize']", { state: "attached" })
  if (
    !(await page.evaluate(() => {
      const [a, b] = document.querySelectorAll("main > section")
      const address = b.querySelector<HTMLAnchorElement>("a[href*='authorize']")
      if (!address || a.querySelector("a[href*='authorize']")) return false
      const params = new URL(address.href).searchParams
      const url = new URL(params.get("redirect_uri")!)
      url.searchParams.set("code", "fixture")
      url.searchParams.set("state", params.get("state")!)
      const field = b.querySelector("input")!
      let bubbled = false
      const heard = () => {
        bubbled = true
      }
      document.addEventListener("paste", heard)
      const data = new DataTransfer()
      data.setData("text/plain", url.href)
      const paste = new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      })
      field.dispatchEvent(paste)
      document.removeEventListener("paste", heard)
      return !field.value && !bubbled && paste.defaultPrevented
    }))
  )
    throw new Error("sign-in view was not isolated")
}
function memory() {
  function total(pid: number): number {
    try {
      const pss = Number(
        /^Pss:\s+(\d+)/m.exec(readFileSync("/proc/" + pid + "/smaps_rollup", "utf8"))?.[1] ?? 0,
      )
      const children = readFileSync("/proc/" + pid + "/task/" + pid + "/children", "utf8")
        .trim()
        .split(" ")
        .filter(Boolean)
      return pss + children.reduce((sum, id) => sum + total(Number(id)), 0)
    } catch {
      return 0
    }
  }
  return Math.round(total(process.pid) / 1024)
}
async function run(page: Page, url: string, shell: boolean) {
  page.on("pageerror", (e) => console.log("page error", e.name))
  await page.goto(url + (shell ? "?shell" : ""))
  let previous = ""
  for (;;) {
    await page
      .waitForFunction(
        (last) =>
          document.body.dataset.failed ??
          (document.body.dataset.step && document.body.dataset.step !== last),
        previous,
        { timeout: 45000 },
      )
      .catch(async () => {
        throw new Error("Timed out at " + previous)
      })
    const { step, failed, processes, codex, reserved, termination } = await page.evaluate(
      () => document.body.dataset,
    )
    if (failed || !step)
      throw new Error("Failed in " + step + " (" + failed + ", " + termination + ")")
    if (termination) {
      console.log("terminal exit", termination)
      await page.evaluate(() => {
        delete document.body.dataset.termination
      })
    }
    if (processes === undefined || !["single", "pair", "base", "resumed", "ended"].includes(step))
      console.log(shell ? "shell" : "direct", step)
    else
      console.log(
        shell ? "shell" : "direct",
        step,
        processes ?? "-",
        codex ?? "-",
        reserved ?? "-",
        memory(),
      )
    if (step === "done") return
    if (step === "login") await login(page)
    await page.evaluate((next) => {
      document.body.dataset.next = next
    }, step)
    previous = step
  }
}
async function main() {
  const config = {
    root,
    plugins: [waffle()],
    logLevel: "warn" as const,
    build: { outDir, emptyOutDir: false, target: "esnext" },
  }
  await build(config)
  stage()
  const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } })
  try {
    const url = server.resolvedUrls!.local[0]
    console.log(
      "launch, phase, guest processes, Codex processes, bytes reserved, browser and harness PSS in MiB",
    )
    const browser = await engine.launch()
    async function exercise(shell: boolean) {
      const page = await browser.newPage({ viewport: { width: 1600, height: 960 } })
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === new URL(url).origin
          ? route.continue()
          : route.abort(),
      )
      try {
        await run(page, url, shell)
      } finally {
        await page.close()
      }
    }
    try {
      for (const shell of [false, true]) await exercise(shell)
    } finally {
      await browser.close()
    }
  } finally {
    await server.close()
  }
}
try {
  await main()
} finally {
  rmSync(outDir, { recursive: true, force: true })
}
