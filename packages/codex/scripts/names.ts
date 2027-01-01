/** Takes the names of the functions out of a program. They are a fifth of it, and the runtime starts no program above 256 MiB. */
import { Reader, sectionsOf, type Section } from "./shared-memory.ts"

const SECTION_CUSTOM = 0
const NAMES = "name"

function holdsNames(program: Uint8Array, { id, from, to }: Section): boolean {
  if (id !== SECTION_CUSTOM) return false
  const reader = new Reader(program, from, to)
  if (reader.number() !== NAMES.length) return false
  const start = reader.at
  reader.skip(NAMES.length)
  return Buffer.from(program.subarray(start, reader.at)).toString() === NAMES
}

export function withoutNames(program: Uint8Array): Uint8Array {
  const sections = sectionsOf(program)
  const kept = sections.filter((section) => !holdsNames(program, section))
  const header = program.subarray(0, sections[0]?.start)
  return Buffer.concat([header].concat(kept.map(({ start, to }) => program.subarray(start, to))))
}
