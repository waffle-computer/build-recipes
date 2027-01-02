import { expect, test } from "bun:test"
import { quotePath, importFiles } from "../import-files.ts"

test("Bash gets the original arguments, including quotes and controls, without raw controls in the paste", () => {
  const names = [
    "\u0080\u009b[201~\u009f",
    "a'b",
    "שלום\n中文\r😁",
    "a $(echo unsafe)",
    "\x1b[201~\t",
    "x\\'y",
  ]
  const args = names.map(quotePath).join(" ")
  // oxlint-disable-next-line no-control-regex -- Check that the paste contains no raw controls.
  expect(args).not.toMatch(/[\r\n\t\x1b\x80-\x9f]/)
  const result = Bun.spawnSync(["bash", "-c", `printf '%s\\0' ${args}`])
  expect(result.stdout.toString() === names.join("\0") + "\0").toBe(true)
})
test("a late file never pastes into the next program", async () => {
  const host = Object.assign(new EventTarget(), { removeAttribute() {} }) as unknown as HTMLElement
  const started = Promise.withResolvers<AbortSignal>(),
    finish = Promise.withResolvers<string[]>()
  let pasted = false
  const mounted = importFiles(host, {
    save: async (_, signal) => {
      started.resolve(signal)
      return finish.promise
    },
    paste: () => {
      pasted = true
    },
    status() {},
  })
  const files = [new File(["image"], "p.png", { type: "image/png" })]
  const paste = (text: string) =>
    host.dispatchEvent(
      Object.assign(new Event("paste", { cancelable: true }), {
        clipboardData: { files, getData: () => text },
      }),
    )
  expect(paste("plain text takes precedence")).toBe(true)
  expect(paste("")).toBe(false)
  const signal = await started.promise
  mounted.dispose()
  expect(signal.aborted).toBe(true)
  finish.resolve(["/image"])
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(pasted).toBe(false)
  expect(paste("")).toBe(true)
})
