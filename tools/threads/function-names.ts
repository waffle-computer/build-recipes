import { WasmReader } from "../wasm-reader.ts"

/** The part of a `name` section that names functions. */
const FUNCTION_NAMES = 1

/** The names of a program's functions, from its `name` section. Two functions can have the same. */
export function functionNames(wasm: Uint8Array): readonly string[] {
  const module = new WebAssembly.Module(new Uint8Array(wasm))
  const [section] = WebAssembly.Module.customSections(module, "name")
  if (section === undefined) throw new Error("The program has no names for its functions")
  const reader = new WasmReader(new Uint8Array(section))
  while (!reader.isDone) {
    const kind = reader.number()
    const part = new WasmReader(reader.take(reader.number()))
    if (kind === FUNCTION_NAMES) return namesIn(part)
  }
  throw new Error("The program has no names for its functions")
}

function namesIn(part: WasmReader): readonly string[] {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  return Array.from({ length: part.number() }, () => {
    part.number() // the function's index
    return decoder.decode(part.take(part.number()))
  })
}
