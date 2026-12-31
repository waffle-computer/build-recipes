import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { wasiCommandPath } from "@waffle-os/runtime/tooling"

// Keep the SDK's packed module initialization and change only EOF on stdin to EIO.
const { runWasiCommand } = await import(pathToFileURL(wasiCommandPath()).href)
const WASI_EIO = 29
const WASI_SUCCESS = 0
const STDIN = 0

interface Host {
  fd_read(fd: number, vectors: number, length: number, count: number): number
}

function injectReadError(host: () => Host, memory: () => WebAssembly.Memory) {
  function read(fd: number, vectors: number, length: number, count: number) {
    const status = host().fd_read(fd, vectors, length, count)
    if (fd !== STDIN || status !== WASI_SUCCESS) return status
    const bytes = new DataView(memory().buffer).getUint32(count, true)
    return bytes === 0 ? WASI_EIO : status
  }
  return { runtimeFs: {}, preview1: { fd_read: read } }
}

const bytes = readFileSync(new URL("../dist/grep.wasm", import.meta.url))
process.exitCode = runWasiCommand(bytes, {
  args: ["grep"].concat(process.argv.slice(2)),
  env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  preopens: {},
  cwd: "/",
  locks: injectReadError,
})
