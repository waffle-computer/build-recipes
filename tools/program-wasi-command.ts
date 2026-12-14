import { pathToFileURL } from "node:url"
import { wasiCommandPath } from "@waffle-os/runtime/tooling"

export type StockPreview1 = Record<string, (...args: never[]) => unknown>

interface WasiCommandModule {
  readonly CommandSignalExit: new (signal: number) => Error & {
    readonly signal: number
    readonly status: number
  }
  readonly ENOSYS: number
  readonly commandProcessImports: (
    memory: () => WebAssembly.Memory,
    dispatch?: () => (() => number) | undefined,
  ) => WebAssembly.ModuleImports
  readonly commandSignalImports: (
    memory: () => WebAssembly.Memory,
    dispatch?: () => (() => number) | undefined,
  ) => WebAssembly.ModuleImports
  readonly runWasiCommand: (
    bytes: Uint8Array,
    options: {
      readonly args: readonly string[]
      readonly env: Readonly<Record<string, string>>
      readonly preopens: Readonly<Record<string, string>>
      readonly cwd?: string
      readonly realtime?: bigint
      readonly requireClockRead?: boolean
      readonly locks: unknown
    },
  ) => number
  readonly stockRuntimeFs: (
    preview1: () => StockPreview1,
    memory: () => WebAssembly.Memory,
    cwd?: string,
  ) => WebAssembly.ModuleImports
  readonly stockRuntimeNet: WebAssembly.ModuleImports
}

const loaded = (await import(pathToFileURL(wasiCommandPath()).href)) as WasiCommandModule

export const {
  CommandSignalExit,
  ENOSYS,
  commandProcessImports,
  commandSignalImports,
  runWasiCommand,
  stockRuntimeFs,
  stockRuntimeNet,
} = loaded
