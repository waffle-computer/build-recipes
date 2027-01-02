// A separate host process for the lifecycle tests.
import { startRelay } from "../server/index.ts"

const stop = Promise.withResolvers<void>()
const shutdown = () => stop.resolve()
process.once("SIGINT", shutdown).once("SIGTERM", shutdown)
const relay = await startRelay({ executable: process.argv[2], origin: "https://guest.invalid" })
try {
  process.stdout.write("ready\n")
  await Promise.race([stop.promise, relay.exited])
} finally {
  await relay.dispose()
}
