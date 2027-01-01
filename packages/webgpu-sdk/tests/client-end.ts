import type { DisplayGpuClient } from "@waffle-os/runtime"

/** Ample time for the page to hear that a client's connection ended. */
const CLIENT_END_WAIT_MS = 10_000

/** A binding that the runtime refused to release, and the client that had it. */
export interface DeferredRevocation {
  readonly client: DisplayGpuClient
  readonly error: unknown
}

function clientEnds({ signal }: DisplayGpuClient, waitMs: number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve(false)
    }, waitMs)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * The errors of refused releases whose client doesn't end. A guest that closes its GPU connection is refused at once, but
 * its client's signal aborts only when the display service has let go of the connection, which can be after the guest's exit.
 */
export async function liveClientErrors(
  revocations: readonly DeferredRevocation[],
  waitMs = CLIENT_END_WAIT_MS,
): Promise<unknown[]> {
  const ended = await Promise.all(revocations.map(({ client }) => clientEnds(client, waitMs)))
  return revocations.filter((_, index) => !ended[index]).map(({ error }) => error)
}
