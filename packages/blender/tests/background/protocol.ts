/**
 * What the suite (Bun) and a session worker (Node) say to each other, one JSON line each way over
 * the worker's stdin and stdout. Its stderr is for diagnostics.
 */

/** The fixed part of every run in one worker. */
export interface SessionSetup {
  /** Host directory mounted read-write at its own path. */
  readonly work: string
  /** The installed Blender, inside `work`. */
  readonly install: string
  /** Variables that tell Blender where its files are, since the guest has none under `/usr`. */
  readonly environment: Readonly<Record<string, string>>
  readonly program: { readonly path: string; readonly wasm: string; readonly receipt: string }
  readonly deadlineMs: number
}

export interface RunRequest {
  readonly args: readonly string[]
  readonly cwd: string
  /** Host file that receives the program's output, stdout first. */
  readonly log: string
}

export interface RunResult {
  /** Exit status, or null when the program did not exit by itself. */
  readonly code: number | null
  /** How the run ended, for a failure message. */
  readonly ending: string
  readonly seconds: number
}
