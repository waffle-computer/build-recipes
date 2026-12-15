import { readFileSync } from "node:fs"
import type { MockGpuService } from "./mock-gpu-service.ts"

export const THREAD_RPC_STATE = {
  IDLE: 0,
  PENDING: 1,
  DONE: 2,
} as const

export const THREAD_RPC_OP = {
  GPU_OPEN: 1,
  GPU_APPEND: 2,
  GPU_COMPLETIONS: 3,
  GPU_PAYLOAD: 4,
  GPU_CLOSE: 5,
  THREAD_SPAWN: 6,
} as const

export const THREAD_RPC_SLOT = {
  STATE: 0,
  OP: 1,
  ARG0: 2,
  ARG1: 3,
  ARG2: 4,
  ARG3: 5,
  RESULT: 6,
  TIMEOUT_LO: 8,
  TIMEOUT_HI: 9,
} as const

export const THREAD_RPC_BYTES = 64

export const PARKED_SYNC_SLOT = {
  COUNT: 0,
  TOTAL: 1,
  CLOSE_COUNT: 2,
} as const

export const PARKED_SYNC_BYTES = 12

export interface WorkerInitMessage {
  readonly kind: "init"
  readonly workerId: number
  readonly tid: number
  readonly isMain: boolean
  readonly startArg: number
  readonly args: readonly string[]
  readonly wasmModule: WebAssembly.Module
  readonly memory: WebAssembly.Memory
  readonly rpcSab: SharedArrayBuffer
  readonly parkedSab: SharedArrayBuffer
}

export type WorkerOutboundMessage =
  | { readonly kind: "rpc"; readonly workerId: number }
  | { readonly kind: "output"; readonly fd: number; readonly text: string }
  | {
      readonly kind: "done"
      readonly workerId: number
      readonly isMain: boolean
      readonly exitCode: number
    }
  | { readonly kind: "error"; readonly workerId: number; readonly message: string }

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
  readonly maxConcurrentCompletionReaders?: number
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

interface PendingCompletionWaiter {
  readonly workerId: number
  readonly rpcI32: Int32Array
  readonly connId: number
  readonly dstPtr: number
  readonly dstLen: number
  readonly timeoutNs: bigint
  readonly outWrittenPtr: number
  timer: ReturnType<typeof setTimeout> | null
}

const THREAD_WASM_MEMORY_INITIAL_PAGES = 256
const THREAD_WASM_MEMORY_MAX_PAGES = 512

function readTimeoutNs(rpcI32: Int32Array): bigint {
  const lo = BigInt(Atomics.load(rpcI32, THREAD_RPC_SLOT.TIMEOUT_LO) >>> 0)
  const hi = BigInt(Atomics.load(rpcI32, THREAD_RPC_SLOT.TIMEOUT_HI))
  return (hi << 32n) | lo
}

function replyWorkerRpc(rpcI32: Int32Array, result: number): void {
  Atomics.store(rpcI32, THREAD_RPC_SLOT.RESULT, result)
  Atomics.store(rpcI32, THREAD_RPC_SLOT.STATE, THREAD_RPC_STATE.DONE)
  Atomics.notify(rpcI32, THREAD_RPC_SLOT.STATE, 1)
}

export async function runThreadedWasiWithMockGpu(
  wasmPath: string,
  args: readonly string[],
  mock: MockGpuService,
): Promise<WasiRunResult> {
  const bytes = readFileSync(wasmPath)
  const wasmModule = new WebAssembly.Module(bytes)
  const memory = new WebAssembly.Memory({
    initial: THREAD_WASM_MEMORY_INITIAL_PAGES,
    maximum: THREAD_WASM_MEMORY_MAX_PAGES,
    shared: true,
  })
  const gpu = mock.imports()
  gpu.setMemory(memory)

  const workerUrl = new URL("./mock-wasi-worker.ts", import.meta.url).href
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const workers = new Map<number, { readonly worker: Worker; readonly rpcI32: Int32Array }>()
  const waiters: PendingCompletionWaiter[] = []
  const parkedSab = new SharedArrayBuffer(PARKED_SYNC_BYTES)
  const parkedI32 = new Int32Array(parkedSab)
  let nextWorkerId = 1
  let nextTid = 1
  let settled = false
  let maxConcurrentCompletionReaders = 0

  let resolveRun!: (result: WasiRunResult) => void
  let rejectRun!: (error: Error) => void
  const donePromise = new Promise<WasiRunResult>((resolve, reject) => {
    resolveRun = resolve
    rejectRun = reject
  })

  const wakePendingCompletions = (): void => {
    if (waiters.length === 0) return
    if (mock.pendingReplyCount === 0 && !mock.isClosed) return
    const ready = waiters.splice(0, waiters.length)
    Atomics.sub(parkedI32, PARKED_SYNC_SLOT.COUNT, ready.length)
    for (const waiter of ready) {
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      const rc = gpu.completions(
        waiter.connId,
        waiter.dstPtr,
        waiter.dstLen,
        waiter.timeoutNs,
        waiter.outWrittenPtr,
      )
      replyWorkerRpc(waiter.rpcI32, rc)
    }
  }

  const cancelAllWaiters = (): void => {
    const remaining = waiters.splice(0, waiters.length)
    if (remaining.length > 0) {
      Atomics.sub(parkedI32, PARKED_SYNC_SLOT.COUNT, remaining.length)
    }
    for (const waiter of remaining) {
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      replyWorkerRpc(waiter.rpcI32, -64)
    }
  }

  const handleCompletionsRpc = (workerId: number, rpcI32: Int32Array): void => {
    const connId = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG0)
    const dstPtr = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG1)
    const dstLen = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG2)
    const outWrittenPtr = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG3)
    const timeoutNs = readTimeoutNs(rpcI32)

    const concurrentReaders = waiters.length + 1
    if (concurrentReaders > maxConcurrentCompletionReaders) {
      maxConcurrentCompletionReaders = concurrentReaders
    }
    if (mock.pendingReplyCount > 0 || mock.isClosed || timeoutNs === 0n) {
      const rc = gpu.completions(connId, dstPtr, dstLen, timeoutNs, outWrittenPtr)
      replyWorkerRpc(rpcI32, rc)
      return
    }

    const entry: PendingCompletionWaiter = {
      workerId,
      rpcI32,
      connId,
      dstPtr,
      dstLen,
      timeoutNs,
      outWrittenPtr,
      timer: null,
    }
    if (timeoutNs > 0n) {
      const ms = Math.max(1, Number(timeoutNs / 1_000_000n))
      entry.timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx < 0) return
        waiters.splice(idx, 1)
        Atomics.sub(parkedI32, PARKED_SYNC_SLOT.COUNT, 1)
        const rc = gpu.completions(connId, dstPtr, dstLen, 0n, outWrittenPtr)
        replyWorkerRpc(rpcI32, rc)
      }, ms)
    }
    waiters.push(entry)
    Atomics.add(parkedI32, PARKED_SYNC_SLOT.COUNT, 1)
    Atomics.add(parkedI32, PARKED_SYNC_SLOT.TOTAL, 1)
    Atomics.notify(parkedI32, PARKED_SYNC_SLOT.TOTAL)
  }

  const handleWorkerRpc = (workerId: number): void => {
    const slot = workers.get(workerId)
    if (!slot) return
    const { rpcI32 } = slot
    const op = Atomics.load(rpcI32, THREAD_RPC_SLOT.OP)
    const a0 = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG0)
    const a1 = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG1)
    const a2 = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG2)
    const a3 = Atomics.load(rpcI32, THREAD_RPC_SLOT.ARG3)

    if (op === THREAD_RPC_OP.GPU_OPEN) {
      replyWorkerRpc(rpcI32, gpu.open(a0, a1))
      return
    }
    if (op === THREAD_RPC_OP.GPU_APPEND) {
      const rc = gpu.append(a0, a1, a2)
      replyWorkerRpc(rpcI32, rc)
      wakePendingCompletions()
      return
    }
    if (op === THREAD_RPC_OP.GPU_COMPLETIONS) {
      handleCompletionsRpc(workerId, rpcI32)
      return
    }
    if (op === THREAD_RPC_OP.GPU_PAYLOAD) {
      replyWorkerRpc(rpcI32, gpu.payload(a0, a1, a2, a3))
      return
    }
    if (op === THREAD_RPC_OP.GPU_CLOSE) {
      const rc = gpu.close(a0)
      Atomics.add(parkedI32, PARKED_SYNC_SLOT.CLOSE_COUNT, 1)
      Atomics.notify(parkedI32, PARKED_SYNC_SLOT.CLOSE_COUNT)
      replyWorkerRpc(rpcI32, rc)
      wakePendingCompletions()
      return
    }
    if (op === THREAD_RPC_OP.THREAD_SPAWN) {
      const tid = spawnGuestWorker(false, a0)
      replyWorkerRpc(rpcI32, tid)
    }
  }

  const spawnGuestWorker = (isMain: boolean, startArg: number): number => {
    const workerId = nextWorkerId++
    const tid = nextTid++
    const rpcSab = new SharedArrayBuffer(THREAD_RPC_BYTES)
    const rpcI32 = new Int32Array(rpcSab)
    const worker = new Worker(workerUrl)
    workers.set(workerId, { worker, rpcI32 })

    worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      const msg = event.data
      if (msg.kind === "rpc") {
        handleWorkerRpc(msg.workerId)
        return
      }
      if (msg.kind === "output") {
        const target = msg.fd === FD.STDOUT ? stdoutChunks : stderrChunks
        target.push(msg.text)
        return
      }
      if (msg.kind === "error") {
        if (!settled) {
          settled = true
          rejectRun(new Error(`WASI worker ${msg.workerId} failed: ${msg.message}`))
        }
        return
      }
      if (msg.isMain && !settled) {
        settled = true
        resolveRun({
          exitCode: msg.exitCode,
          stdout: stdoutChunks.join(""),
          stderr: stderrChunks.join(""),
          maxConcurrentCompletionReaders,
        })
      } else if (!msg.isMain) {
        workers.delete(msg.workerId)
        worker.terminate()
      }
    }
    worker.onerror = (event: ErrorEvent) => {
      if (!settled) {
        settled = true
        rejectRun(new Error(`WASI worker ${workerId} error: ${event.message}`))
      }
    }

    const initMsg: WorkerInitMessage = {
      kind: "init",
      workerId,
      tid,
      isMain,
      startArg,
      args,
      wasmModule,
      memory,
      rpcSab,
      parkedSab,
    }
    worker.postMessage(initMsg)
    return tid
  }

  spawnGuestWorker(true, 0)
  try {
    return await donePromise
  } finally {
    cancelAllWaiters()
    for (const entry of workers.values()) {
      entry.worker.terminate()
    }
    workers.clear()
  }
}
