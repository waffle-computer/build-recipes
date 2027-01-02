import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { defineProgramPackage } from "@waffle-os/runtime/programs"
import { prepareSources, root } from "../scripts/source.ts"
import { SERVER } from "./model-server.ts"

export const CODEX = "/usr/bin/codex"
export const HOST = "/usr/bin/codex-code-mode-host"
export const HOME = "/home/user"
export const WORK = "/work"

// Codex asks a service for its models if it has a login for it. The login here is the output of a command, and any output will do.
// The name decides which tools Codex offers, so it is the one of OpenAI's own service.
const CONFIG = `model_provider = "test"
[model_providers.test]
name = "OpenAI"
base_url = "http://${SERVER.host}:${SERVER.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
auth = { command = "${CODEX}", args = ["--version"] }
[features]
plugins = false
[analytics]
enabled = false
[projects."${WORK}"]
trust_level = "trusted"
# Codex has offered the newer model before, so its offer does not come in the middle of a test.
[notice.model_migrations]
"gpt-5.5" = "gpt-6-sol"
`

export interface Model {
  readonly slug: string
  readonly tool_mode?: string | null
}

const { workspace } = await prepareSources()
/** The models that this version of Codex knows without a service. */
export const builtInModels = (
  JSON.parse(readFileSync(join(workspace, "models-manager/models.json"), "utf8")) as {
    models: Model[]
  }
).models

/** A Waffle with the built program, the settings that the recipe ships and a model service of the test. */
export async function guestWithCodex({ helper = true } = {}): Promise<Runtime> {
  const ready = process.env.CODEX_PREPARED_WASM
  const readyHost = helper ? process.env.CODEX_PREPARED_HOST_WASM : undefined
  const preparedReceipts = [ready, readyHost].flatMap((file) =>
    file ? [JSON.parse(readFileSync(file + ".json", "utf8"))] : [],
  )
  const runtime = createRuntime({ preparedReceipts })
  const wasm = pathToFileURL(ready ?? join(root, ".build/codex.wasm"))
  const programs = [{ path: CODEX, wasm }]
  if (helper)
    programs.push({
      path: HOST,
      wasm: pathToFileURL(readyHost ?? join(root, ".build/codex-code-mode-host.wasm")),
    })
  await runtime.programs.onDemand(defineProgramPackage({ name: "codex", programs }))
  for (const folder of ["/tmp", WORK, `${HOME}/.codex`, "/etc/codex/rules"])
    await runtime.filesystem.mkdirp(folder)
  for (const name of ["config.toml", "rules/harmless.rules"])
    await runtime.filesystem.writeFile(
      `/etc/codex/${name}`,
      readFileSync(join(root, "config", name)),
    )
  await runtime.filesystem.writeFile(`${HOME}/.codex/config.toml`, CONFIG)
  return runtime
}
