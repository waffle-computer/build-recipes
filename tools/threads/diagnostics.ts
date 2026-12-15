import type { OperationImage, Runtime } from "@waffle-os/runtime"
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
const OperationDiagnosticsStatus = {
  EMPTY: "empty",
  RECORDING: "recording",
} as const

const MAIN_THREAD_ID = 1

function readOperationImages(runtime: Runtime): {
  readonly owned: readonly OperationImage[]
  readonly departed: readonly OperationImage[]
} {
  const snapshot = runtime.operationDiagnostics()
  if (snapshot.status === OperationDiagnosticsStatus.EMPTY) {
    return { owned: [], departed: [] }
  }
  assert(
    snapshot.status === OperationDiagnosticsStatus.RECORDING,
    `Operation diagnostics must be recording, got ${snapshot.status}`,
  )
  assert(snapshot.skippedImages === 0, `Incomplete thread history: ${snapshot.skippedImages}`)
  return snapshot
}

export function threadBaseline(runtime: Runtime): number {
  const { owned, departed } = readOperationImages(runtime)
  assert(owned.length === 0, `Previous command still owns ${owned.length} thread(s)`)
  return departed.reduce((max, image) => Math.max(max, image.captureId), 0)
}

const WAIT_CAP_MS = 30_000
const POLL_MS = 10

function siblings(records: readonly OperationImage[], baseline: number) {
  const current = records.filter((image) => image.captureId > baseline)
  const main = current.find((image) => image.tid === MAIN_THREAD_ID)
  if (!main) {
    assert(current.length === 0, "missing main image")
    return []
  }
  const tids = current.map((image) => {
    assert(
      image.pid === main.pid && image.generation === main.generation,
      "unexpected process or generation",
    )
    return image.tid
  })
  assert(new Set(tids).size === tids.length, "a thread id was recorded twice")
  const secondary = tids.filter((tid) => tid !== MAIN_THREAD_ID)
  secondary.sort((a, b) => a - b)
  return secondary
}

export function departedThreads(runtime: Runtime, baseline: number) {
  const { owned, departed } = readOperationImages(runtime)
  assert(!owned.length, "a thread outlived its process")
  return siblings(departed, baseline)
}

export function assertDepartedSiblingThreads(
  runtime: Runtime,
  baseline: number,
  expectedCount: number,
  label: string,
) {
  const tids = departedThreads(runtime, baseline)
  assert(
    tids.length === expectedCount,
    `${label}: expected ${expectedCount} siblings, saw ${tids.length}`,
  )
}

/** The caller withholds stdin until both dd threads are live. */
export async function ownedThreads(runtime: Runtime, baseline: number, count: number) {
  const deadline = Date.now() + WAIT_CAP_MS
  for (;;) {
    const { owned, departed } = readOperationImages(runtime)
    const tids = siblings(owned, baseline)
    if (tids.length >= count) return tids
    assert(!departed.some((image) => image.captureId > baseline), "dd exited before input")
    assert(Date.now() < deadline, `saw ${tids.length} of ${count} threads start`)
    await new Promise((settle) => setTimeout(settle, POLL_MS))
  }
}

export function assertGitThreads(runtime: Runtime, baseline: number, label: string): void {
  const { owned, departed } = readOperationImages(runtime)
  assert(owned.length === 0, `${label}: live images after exit`)
  const current = departed.filter((image) => image.captureId > baseline)
  const groups = Map.groupBy(current, (image) => `${image.pid}/${image.generation}`)
  let siblings = 0
  for (const group of groups.values()) {
    const tids = group.map((image) => image.tid)
    assert(new Set(tids).size === tids.length, `${label}: duplicate thread id`)
    assert(
      group.some((image) => image.tid === MAIN_THREAD_ID),
      `${label}: missing main thread`,
    )
    assert(
      group.every((image) => !image.pipeReadWait?.retirement),
      `${label}: unconfirmed retirement`,
    )
    siblings += group.filter((image) => image.tid !== MAIN_THREAD_ID).length
  }
  assert(siblings > 0, `${label}: no sibling threads observed`)
}
