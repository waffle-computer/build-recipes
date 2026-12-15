import { readFileSync } from "node:fs"

export interface MockGpuImports {
  readonly open: (flags: number, outPtr: number) => number
  readonly append: (connId: number, ptr: number, len: number) => number
  readonly completions: (
    connId: number,
    dstPtr: number,
    dstLen: number,
    timeoutNs: bigint,
    outWrittenPtr: number,
  ) => number
  readonly payload: (connId: number, handlePtr: number, dstPtr: number, dstLen: number) => number
  readonly close: (connId: number) => number
  readonly setMemory: (mem: WebAssembly.Memory) => void
}

const ERRNO = {
  SUCCESS: 0,
  BADF: 8,
  NOSYS: 52,
} as const

const FD = {
  STDOUT: 1,
  STDERR: 2,
} as const

class WasiExit extends Error {
  readonly code: number
  constructor(code: number) {
    super(`WASI proc_exit(${code})`)
    this.code = code
  }
}

export interface WasiRunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export function runWasiWithMockGpu(
  wasmPath: string,
  args: readonly string[],
  gpu: MockGpuImports,
): WasiRunResult {
  const bytes = readFileSync(wasmPath)
  const module = new WebAssembly.Module(bytes)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const encodedArgs = args.map((arg) => encoder.encode(`${arg}\0`))
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  let memory: WebAssembly.Memory | null = null

  const view = (): DataView => {
    if (!memory) throw new Error("Wasm memory not initialized")
    return new DataView(memory.buffer)
  }
  const u8 = (): Uint8Array => {
    if (!memory) throw new Error("Wasm memory not initialized")
    return new Uint8Array(memory.buffer)
  }

  const wasiImports = {
    args_sizes_get(argcPtr: number, bufSizePtr: number): number {
      const total = encodedArgs.reduce((sum, item) => sum + item.byteLength, 0)
      const dv = view()
      dv.setUint32(argcPtr, encodedArgs.length, true)
      dv.setUint32(bufSizePtr, total, true)
      return ERRNO.SUCCESS
    },
    args_get(argvPtr: number, argvBufPtr: number): number {
      const dv = view()
      const mem = u8()
      let cursor = argvBufPtr
      for (let i = 0; i < encodedArgs.length; i += 1) {
        const arg = encodedArgs[i]!
        dv.setUint32(argvPtr + i * 4, cursor, true)
        mem.set(arg, cursor)
        cursor += arg.byteLength
      }
      return ERRNO.SUCCESS
    },
    clock_time_get(_id: number, _precision: bigint, outPtr: number): number {
      view().setBigUint64(outPtr, BigInt(Math.floor(performance.now() * 1_000_000)), true)
      return ERRNO.SUCCESS
    },
    fd_prestat_get(): number {
      return ERRNO.BADF
    },
    fd_prestat_dir_name(): number {
      return ERRNO.BADF
    },
    fd_fdstat_get(fd: number, outPtr: number): number {
      if (fd !== FD.STDOUT && fd !== FD.STDERR) return ERRNO.BADF
      const mem = u8()
      mem.fill(0, outPtr, outPtr + 24)
      mem[outPtr] = 2 // CHARACTER_DEVICE
      return ERRNO.SUCCESS
    },
    fd_close(): number {
      return ERRNO.SUCCESS
    },
    fd_seek(): number {
      return ERRNO.NOSYS
    },
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      const dv = view()
      const mem = u8()
      let total = 0
      const target = fd === FD.STDOUT ? stdoutChunks : stderrChunks
      for (let i = 0; i < iovsLen; i += 1) {
        const base = dv.getUint32(iovsPtr + i * 8, true)
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true)
        target.push(decoder.decode(mem.subarray(base, base + len)))
        total += len
      }
      dv.setUint32(nwrittenPtr, total, true)
      return ERRNO.SUCCESS
    },
    poll_oneoff(): number {
      return ERRNO.NOSYS
    },
    proc_exit(code: number): never {
      throw new WasiExit(code)
    },
  }

  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: wasiImports,
    runtime_proc: { signal: () => 0, clock_nanosleep: () => 0 },
    runtime_gpu: {
      open: gpu.open,
      append: gpu.append,
      completions: gpu.completions,
      payload: gpu.payload,
      close: gpu.close,
    },
  })

  const exportedMemory = instance.exports.memory
  if (!(exportedMemory instanceof WebAssembly.Memory)) {
    throw new Error("Guest Wasm missing exported memory")
  }
  memory = exportedMemory
  gpu.setMemory(memory)

  const start = instance.exports._start
  if (typeof start !== "function") {
    throw new Error("Guest Wasm missing _start export")
  }

  let exitCode = 0
  try {
    start()
  } catch (error) {
    if (error instanceof WasiExit) {
      exitCode = error.code
    } else {
      throw error
    }
  }

  return {
    exitCode,
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
  }
}
