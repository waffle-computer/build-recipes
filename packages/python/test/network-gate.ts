import { fileURLToPath } from "node:url"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { DnsWorld } from "../../../tools/network-fixtures/dns-world.ts"
import { hostDnsTransport, hostUdpTransport } from "../../../tools/network-fixtures/host-udp.ts"
import { UdpEgressWorld } from "../../../tools/network-fixtures/udp-egress-world.ts"
import { serveTestFiles, type TestServer } from "./assets-server.ts"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))

export interface NetworkGate extends AsyncDisposable {
  readonly runtime: Runtime
  readonly server: TestServer
  readonly dns: DnsWorld
  readonly udp: UdpEgressWorld
}

export interface NetworkGateOptions {
  /** How teardown disposes the runtime. Tests inject a failing disposal. */
  readonly disposeRuntime?: (runtime: Runtime) => Promise<void>
}

export async function openNetworkGate(options: NetworkGateOptions = {}): Promise<NetworkGate> {
  const disposeRuntime = options.disposeRuntime ?? ((runtime: Runtime) => runtime.dispose())
  await using stack = new AsyncDisposableStack()
  const dns = stack.adopt(new DnsWorld(hostDnsTransport()), (world) => world.dispose())
  const udp = stack.adopt(new UdpEgressWorld(hostUdpTransport()), (world) => world.dispose())
  const server = stack.adopt(await serveTestFiles(packageRoot), (served) => served.close())
  const runtime = stack.adopt(
    createRuntime({
      workers: {
        fs: new URL(import.meta.resolve("@waffle-os/runtime/workers/fs")),
        notification: new URL(import.meta.resolve("@waffle-os/runtime/workers/notification")),
        processOwner: new URL(import.meta.resolve("@waffle-os/runtime/workers/process-owner")),
      },
      filesystem: { storage: "memory" },
    }),
    disposeRuntime,
  )
  await udp.start()
  const owned = stack.move()
  return { runtime, server, dns, udp, [Symbol.asyncDispose]: () => owned.disposeAsync() }
}

/** The Preview 1 worker the gate's Python launches run in. */
export const preview1WorkerUrl = new URL(import.meta.resolve("@waffle-os/runtime/workers/preview1"))
