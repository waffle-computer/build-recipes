const ANNOTATION = /^::(?:error|warning)\b/

export interface LabelledOutput {
  readonly add: (chunk: Uint8Array) => void
  /** Writes a last line that had no newline. */
  readonly end: () => void
}

/**
 * Names the gate on every line, and writes whole lines only, so the output of gates that run side
 * by side stays readable. GitHub reads an annotation only at the start of a line, so those keep it.
 */
export function labelledOutput(label: string, write: (text: string) => void): LabelledOutput {
  const decoder = new TextDecoder()
  let rest = ""
  const writeLine = (line: string) =>
    write(ANNOTATION.test(line) ? `${line}\n` : `[${label}] ${line}\n`)
  return {
    add: (chunk) => {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n")
      rest = lines.pop() ?? ""
      for (const line of lines) writeLine(line)
    },
    end: () => {
      rest += decoder.decode()
      if (rest !== "") writeLine(rest)
      rest = ""
    },
  }
}
