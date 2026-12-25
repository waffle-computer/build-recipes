import assert from "node:assert/strict"

export const Run = { Edit: "edit", Reopen: "reopen" } as const
export type Run = (typeof Run)[keyof typeof Run]

export interface Guest {
  owner: { pid: number; generation: number; directory: string }
  actualMaximumPages: number
  chargedBytes: number
}

const PAGE_BYTES = 65_536
const PREFIX = "WORKBENCH_RESOURCE"

function positive(field: string | undefined) {
  const value = Number(field)
  assert.ok(Number.isSafeInteger(value) && value > 0, "Invalid Workbench resource counter")
  return value
}

function guestSamples(log: string) {
  let pid: number | undefined
  let samples = 0
  let sampledMaxThreads = 0
  let sampledMaxLinearBytes = 0
  for (const line of log.split(/\r?\n/)) {
    if (!line.startsWith(PREFIX)) continue
    const match = /^ (\d+) (\d+) (\d+)$/.exec(line.slice(PREFIX.length))
    assert.ok(match, "Unreadable Workbench resource sample")
    const current = positive(match[1])
    pid ??= current
    assert.equal(current, pid, "Blender PID changed during observation")
    const bytes = positive(match[3])
    assert.equal(bytes % PAGE_BYTES, 0, "Expected whole Wasm pages")
    sampledMaxLinearBytes = Math.max(sampledMaxLinearBytes, bytes)
    sampledMaxThreads = Math.max(sampledMaxThreads, positive(match[2]))
    samples++
  }
  assert.ok(pid, "No Blender resource samples")
  return { pid, samples, sampledMaxThreads, sampledMaxLinearBytes }
}

export function resourceReport(
  run: Run,
  log: string,
  live: readonly Guest[] | string,
  complete: boolean,
) {
  try {
    if (typeof live === "string") throw new Error(live)
    const { pid, ...observed } = guestSamples(log)
    const matches = live.filter((guest) => guest.owner.pid === pid)
    const guest = matches[0]
    assert.ok(guest && matches.length === 1, `Expected one live backing for Blender PID ${pid}`)
    const { owner, chargedBytes, actualMaximumPages } = guest
    assert.ok(
      owner.directory && Number.isSafeInteger(owner.generation) && owner.generation > 0,
      "Invalid Blender owner",
    )
    const maximumLinearBytes = actualMaximumPages * PAGE_BYTES
    assert.ok(
      Number.isSafeInteger(maximumLinearBytes) &&
        Number.isSafeInteger(chargedBytes) &&
        chargedBytes >= 0,
      "Invalid backing size",
    )
    assert.ok(observed.sampledMaxLinearBytes <= maximumLinearBytes, "Linear memory exceeds maximum")
    return {
      run,
      complete,
      owner,
      ...observed,
      maximumLinearBytes,
      chargedBytesAtReady: chargedBytes,
    }
  } catch (error) {
    return { run, complete: false, error: String(error) }
  }
}
