import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { validatePreparedProgram } from "@waffle-os/runtime/tooling"
import { verifyPythonProducerReceipt } from "../../../tools/payloads/python-descriptor.ts"
import { fromReleaseStdlibDescriptor } from "../scripts/stdlib.ts"
import { runNetworkCases } from "./network-cases.ts"
import { openNetworkGate, preview1WorkerUrl } from "./network-gate.ts"

const distDir = fileURLToPath(new URL("../dist", import.meta.url))
const wasmBytes = readFileSync(resolve(distDir, "python.wasm"))
const derivation = JSON.parse(readFileSync(resolve(distDir, "python-program.json"), "utf8"))
const producerBytes = readFileSync(resolve(distDir, "python-build.json"))
const { descriptor } = verifyPythonProducerReceipt(distDir, producerBytes)
const { receipt: prepared } = validatePreparedProgram(derivation, wasmBytes, producerBytes)

await using gate = await openNetworkGate()
const outcome = await runNetworkCases(
  gate.runtime,
  {
    workerUrl: preview1WorkerUrl,
    wasmUrl: new URL("/dist/python.wasm", gate.server.origin),
    archiveUrl: new URL("/dist/python-stdlib.tgz", gate.server.origin),
    prepared,
    stdlib: fromReleaseStdlibDescriptor(descriptor),
  },
  gate.dns,
  gate.udp,
)
console.log(JSON.stringify({ engine: "Bun", bun: Bun.version, ...outcome }))
