/** Reads the bytes of a Wasm module or of one of its sections in order. */
export class WasmReader {
  readonly #bytes: Uint8Array
  #offset = 0

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes
  }

  get isDone(): boolean {
    return this.#offset === this.#bytes.length
  }

  /** An unsigned number in LEB128, seven bits in every byte. */
  number(): number {
    let value = 0
    let scale = 1
    for (;;) {
      const [byte] = this.take(1)
      value += (byte! & 0x7f) * scale
      if (byte! < 0x80) return value
      scale *= 0x80
    }
  }

  take(length: number): Uint8Array {
    const end = this.#offset + length
    if (end > this.#bytes.length) throw new Error("The Wasm bytes end too early")
    const taken = this.#bytes.subarray(this.#offset, end)
    this.#offset = end
    return taken
  }
}
