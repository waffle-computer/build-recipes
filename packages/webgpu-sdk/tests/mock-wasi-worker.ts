import {
  PARKED_SYNC_SLOT,
  THREAD_RPC_OP,
  THREAD_RPC_SLOT,
  THREAD_RPC_STATE,
  type WorkerInitMessage,
  type WorkerOutboundMessage,
} from "./mock-wasi-runner.ts"

const ERRNO = {
  SUCCESS: 0,
  BADF: 8,
  NOSYS: 52,
} as const

const FD = {
  STDOUT: 1,
  STDERR: 2,
} as const

const SUBSCRIPTION_CLOCK_TAG = 0
const SUBSCRIPTION_ABSTIME_FLAG = 1
const WASI_EVENT_BYTES = 32
const PARKED_WAIT_SLICE_MS = 10

class WasiExit extends Error {
  readonly code: number
  constructor(code: number) {
    super(`WASI proc_exit(${code})`)
    this.code = code
  }
}

const sleepI32 = new Int32Array(new SharedArrayBuffer(4))

function sleepMs(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(sleepI32, 0, 0, ms)
}

function nowNs(): bigint {
  return BigInt(Math.floor(performance.now() * 1_000_000))
}

function sendOutbound(msg: WorkerOutboundMessage): void {
  globalThis.postMessage(msg)
}

function createRpcCaller(workerId: number, rpcI32: Int32Array) {
  return (op: number, a0: number, a1: number, a2: number, a3: number, timeoutNs = 0n): number => {
    Atomics.store(rpcI32, THREAD_RPC_SLOT.OP, op)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.ARG0, a0)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.ARG1, a1)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.ARG2, a2)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.ARG3, a3)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.TIMEOUT_LO, Number(timeoutNs & 0xffffffffn) | 0)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.TIMEOUT_HI, Number((timeoutNs >> 32n) & 0xffffffffn) | 0)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.STATE, THREAD_RPC_STATE.PENDING)
    sendOutbound({ kind: "rpc", workerId })
    while (Atomics.load(rpcI32, THREAD_RPC_SLOT.STATE) === THREAD_RPC_STATE.PENDING) {
      Atomics.wait(rpcI32, THREAD_RPC_SLOT.STATE, THREAD_RPC_STATE.PENDING)
    }
    const result = Atomics.load(rpcI32, THREAD_RPC_SLOT.RESULT)
    Atomics.store(rpcI32, THREAD_RPC_SLOT.STATE, THREAD_RPC_STATE.IDLE)
    return result
  }
}

function runWorker(init: WorkerInitMessage): void {
  const rpcI32 = new Int32Array(init.rpcSab)
  const parkedI32 = new Int32Array(init.parkedSab)
  const callRpc = createRpcCaller(init.workerId, rpcI32)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const encodedArgs = init.args.map((arg) => encoder.encode(`${arg}\0`))
  const view = (): DataView => new DataView(init.memory.buffer)
  const u8 = (): Uint8Array => new Uint8Array(init.memory.buffer)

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
      view().setBigUint64(outPtr, nowNs(), true)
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
      mem[outPtr] = 2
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
      const parts: string[] = []
      for (let i = 0; i < iovsLen; i += 1) {
        const base = dv.getUint32(iovsPtr + i * 8, true)
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true)
        parts.push(decoder.decode(mem.slice(base, base + len)))
        total += len
      }
      if (parts.length > 0) {
        sendOutbound({ kind: "output", fd, text: parts.join("") })
      }
      dv.setUint32(nwrittenPtr, total, true)
      return ERRNO.SUCCESS
    },
    poll_oneoff(inPtr: number, outPtr: number, nsubscriptions: number, neventsPtr: number): number {
      if (nsubscriptions === 0) {
        view().setUint32(neventsPtr, 0, true)
        return ERRNO.SUCCESS
      }
      const dv = view()
      const userdata = dv.getBigUint64(inPtr, true)
      const tag = dv.getUint8(inPtr + 8)
      if (tag !== SUBSCRIPTION_CLOCK_TAG) return ERRNO.NOSYS
      const timeout = dv.getBigUint64(inPtr + 24, true)
      const flags = dv.getUint16(inPtr + 40, true)
      const waitNs = (flags & SUBSCRIPTION_ABSTIME_FLAG) !== 0 ? timeout - nowNs() : timeout
      if (waitNs > 0n) {
        sleepMs(Math.max(1, Number(waitNs / 1_000_000n)))
      }
      const mem = u8()
      mem.fill(0, outPtr, outPtr + WASI_EVENT_BYTES)
      dv.setBigUint64(outPtr, userdata, true)
      dv.setUint16(outPtr + 8, ERRNO.SUCCESS, true)
      dv.setUint8(outPtr + 10, SUBSCRIPTION_CLOCK_TAG)
      dv.setUint32(neventsPtr, 1, true)
      return ERRNO.SUCCESS
    },
    sched_yield(): number {
      sleepMs(1)
      return ERRNO.SUCCESS
    },
    proc_exit(code: number): never {
      throw new WasiExit(code)
    },
  }

  const instance = new WebAssembly.Instance(init.wasmModule, {
    env: { memory: init.memory },
    wasi: {
      "thread-spawn": (startArg: number): number =>
        callRpc(THREAD_RPC_OP.THREAD_SPAWN, startArg, 0, 0, 0),
    },
    wasi_snapshot_preview1: wasiImports,
    runtime_proc: {
      signal: () => 0,
      clock_nanosleep: (
        _clockId: number,
        flags: number,
        reqPtr: number,
        _remPtr: number,
      ): number => {
        const dv = view()
        const sec = dv.getBigInt64(reqPtr, true)
        const nsec = dv.getInt32(reqPtr + 8, true)
        const targetNs = sec * 1_000_000_000n + BigInt(nsec)
        const waitNs = (flags & SUBSCRIPTION_ABSTIME_FLAG) !== 0 ? targetNs - nowNs() : targetNs
        if (waitNs > 0n) {
          sleepMs(Math.max(1, Number(waitNs / 1_000_000n)))
        }
        return 0
      },
    },
    runtime_gpu: {
      open: (flags: number, outPtr: number): number =>
        callRpc(THREAD_RPC_OP.GPU_OPEN, flags, outPtr, 0, 0),
      append: (connId: number, ptr: number, len: number): number =>
        callRpc(THREAD_RPC_OP.GPU_APPEND, connId, ptr, len, 0),
      completions: (
        connId: number,
        dstPtr: number,
        dstLen: number,
        timeoutNs: bigint,
        outWrittenPtr: number,
      ): number =>
        callRpc(THREAD_RPC_OP.GPU_COMPLETIONS, connId, dstPtr, dstLen, outWrittenPtr, timeoutNs),
      payload: (connId: number, handlePtr: number, dstPtr: number, dstLen: number): number =>
        callRpc(THREAD_RPC_OP.GPU_PAYLOAD, connId, handlePtr, dstPtr, dstLen),
      close: (connId: number): number => callRpc(THREAD_RPC_OP.GPU_CLOSE, connId, 0, 0, 0),
    },
    test_sync: {
      parked_completions_total: (): number => Atomics.load(parkedI32, PARKED_SYNC_SLOT.TOTAL),
      wait_parked_completions: (targetTotal: number): number => {
        for (;;) {
          const cur = Atomics.load(parkedI32, PARKED_SYNC_SLOT.TOTAL)
          if (cur >= targetTotal) return Atomics.load(parkedI32, PARKED_SYNC_SLOT.COUNT)
          Atomics.wait(parkedI32, PARKED_SYNC_SLOT.TOTAL, cur, PARKED_WAIT_SLICE_MS)
        }
      },
      gpu_close_count: (): number => Atomics.load(parkedI32, PARKED_SYNC_SLOT.CLOSE_COUNT),
      wait_gpu_close_count: (targetCount: number): number => {
        for (;;) {
          const cur = Atomics.load(parkedI32, PARKED_SYNC_SLOT.CLOSE_COUNT)
          if (cur >= targetCount) return cur
          Atomics.wait(parkedI32, PARKED_SYNC_SLOT.CLOSE_COUNT, cur, PARKED_WAIT_SLICE_MS)
        }
      },
    },
  })

  let exitCode = 0
  try {
    if (init.isMain) {
      const start = instance.exports._start
      if (typeof start !== "function") throw new Error("Threaded guest missing _start")
      start()
    } else {
      const threadStart = instance.exports.wasi_thread_start
      if (typeof threadStart !== "function") {
        throw new Error("Threaded guest missing wasi_thread_start")
      }
      threadStart(init.tid, init.startArg)
    }
  } catch (error: unknown) {
    if (error instanceof WasiExit) {
      exitCode = error.code
    } else {
      sendOutbound({
        kind: "error",
        workerId: init.workerId,
        message: error instanceof Error ? (error.stack ?? error.message) : String(error),
      })
      return
    }
  }
  sendOutbound({ kind: "done", workerId: init.workerId, isMain: init.isMain, exitCode })
}

globalThis.onmessage = (event: MessageEvent<WorkerInitMessage>) => {
  if (event.data.kind === "init") {
    runWorker(event.data)
  }
}
