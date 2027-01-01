/** The part of a `name` section that names functions. */
const FUNCTION_NAMES = 1;

/** Reads the bytes of a `name` section in order. */
class SectionReader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get isDone(): boolean {
    return this.#offset === this.#bytes.length;
  }

  /** An unsigned number in LEB128, seven bits in every byte. */
  number(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const [byte] = this.take(1);
      value += (byte! & 0x7f) * scale;
      if (byte! < 0x80) return value;
      scale *= 0x80;
    }
  }

  take(length: number): Uint8Array {
    const end = this.#offset + length;
    if (end > this.#bytes.length) throw new Error("The name section ends too early");
    const taken = this.#bytes.subarray(this.#offset, end);
    this.#offset = end;
    return taken;
  }
}

/** The names of a program's functions, from its `name` section. Two functions can have the same. */
export function functionNames(wasm: Uint8Array): readonly string[] {
  const module = new WebAssembly.Module(new Uint8Array(wasm));
  const [section] = WebAssembly.Module.customSections(module, "name");
  if (section === undefined) throw new Error("The program has no names for its functions");
  const reader = new SectionReader(new Uint8Array(section));
  while (!reader.isDone) {
    const kind = reader.number();
    const part = new SectionReader(reader.take(reader.number()));
    if (kind === FUNCTION_NAMES) return namesIn(part);
  }
  throw new Error("The program has no names for its functions");
}

function namesIn(part: SectionReader): readonly string[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return Array.from({ length: part.number() }, () => {
    part.number(); // the function's index
    return decoder.decode(part.take(part.number()));
  });
}
