/** Stands in for browser-daemon.ts in scenes.test.ts. It "renders" by copying recorded frames. */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { basename, join } from "node:path"

export interface Replay {
  readonly gpu: { readonly vendor: string; readonly architecture: string }
  readonly guestSha256: string
  /** Holds <category>/<scene>.png. A scene without a file renders no frame. */
  readonly frames: string
  /** A file that something else overwrites while the scenes render. */
  readonly overwritten?: string
}

const output = process.argv.at(-1)!
const replay = JSON.parse(readFileSync(process.env.REPLAY!, "utf8")) as Replay

function render(request: { argv: string[]; outputDir: string | null }) {
  const blends = request.argv.filter((argument) => argument.endsWith(".blend"))
  const frames = blends.flatMap((blend) => {
    const [category, file] = blend.split("/").slice(-2) as [string, string]
    const scene = basename(file, ".blend")
    const recorded = join(replay.frames, category, `${scene}.png`)
    if (!request.outputDir || !existsSync(recorded)) return []
    const frame = join(request.outputDir, `tmp_${scene}0001.png`)
    mkdirSync(request.outputDir, { recursive: true })
    copyFileSync(recorded, frame)
    return [frame]
  })
  if (replay.overwritten) writeFileSync(replay.overwritten, "overwritten")
  return frames
}

const control = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  routes: {
    "/sync": () => Response.json({}),
    "/exec": async (request) =>
      Response.json({
        exitCode: 0,
        stdout: "",
        stderr: "",
        wallMs: 1,
        webgpuErrors: 0,
        bindFailed: 0,
        drawDeclined: 0,
        pageErrors: [],
        consoleErrors: [],
        outputFiles: render((await request.json()) as Parameters<typeof render>[0]),
        crashed: false,
        timedOut: false,
      }),
  },
})
process.stdin.on("end", () => process.exit(0)).resume()
const state = {
  port: control.port,
  blenderSha256: replay.guestSha256,
  waffleOsSha256: replay.guestSha256,
  adapter: { page: replay.gpu, worker: replay.gpu },
  browserVersion: "161.0.8219.4",
}
writeFileSync(join(output, "daemon.tmp"), JSON.stringify(state))
renameSync(join(output, "daemon.tmp"), join(output, "daemon.json"))
