/** A hidden page gets no animation frames, and those it asked for arrive once it is shown. */
export class PageVisibility {
  #hidden = false
  readonly #held: FrameRequestCallback[] = []
  readonly #native = globalThis.requestAnimationFrame.bind(globalThis)

  constructor() {
    globalThis.requestAnimationFrame = (callback) =>
      this.#native((time) => {
        if (this.#hidden) this.#held.push(callback)
        else callback(time)
      })
  }

  hide(): void {
    this.#hidden = true
  }

  show(): void {
    this.#hidden = false
    for (const callback of this.#held.splice(0)) this.#native(callback)
  }

  restore(): void {
    this.show()
    globalThis.requestAnimationFrame = this.#native
  }
}
