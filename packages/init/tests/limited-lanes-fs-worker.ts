import { installFilesystemWorker } from "@waffle-os/runtime/adapter/worker"
import { PROGRAM_LIMIT_LANES } from "./program-limit.ts"

const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

installFilesystemWorker(scope, { maxLanes: PROGRAM_LIMIT_LANES })
