/** Sizes and places in upstream's `struct magic`, which is `FILE_MAGICSIZE` long, in `file.h`. */
export const RECORD = { BYTES: 432, LEVEL: 2, LINE: 20, LINE_BYTES: 4, VALUE: 32 } as const

/** A test with everything that depends on it. */
interface Entry {
  /** What upstream sorts by: the first record without its line number. */
  readonly key: Buffer
  readonly bytes: Buffer
}

function entriesOf(database: Buffer): Entry[] {
  const starts: number[] = []
  // The first record is the header of the file.
  for (let start = RECORD.BYTES; start < database.length; start += RECORD.BYTES) {
    if (database[start + RECORD.LEVEL] === 0) starts.push(start)
  }
  return starts.map((start, index) => {
    const key = Buffer.from(database.subarray(start, start + RECORD.BYTES))
    key.fill(0, RECORD.LINE, RECORD.LINE + RECORD.LINE_BYTES)
    return { key, bytes: database.subarray(start, starts[index + 1]) }
  })
}

/** Runs of neighbours that upstream's comparison calls equal. */
function ties(entries: readonly Entry[]): Buffer[][] {
  const runs: Buffer[][] = []
  let previous: Buffer | undefined
  for (const { key, bytes } of entries) {
    if (previous?.equals(key)) runs.at(-1)?.push(bytes)
    else runs.push([bytes])
    previous = key
  }
  return runs
}

/**
 * A compiled database with each run of equal entries in one fixed order. Upstream's comparison calls DER entries with
 * the same first test equal, so the C library's `qsort` decides which comes first. All else stays where it is.
 */
export function withSettledTies(database: Uint8Array): Buffer {
  const bytes = Buffer.from(database.buffer, database.byteOffset, database.byteLength)
  const entries = ties(entriesOf(bytes)).flatMap((run) => run.toSorted(Buffer.compare))
  return Buffer.concat([bytes.subarray(0, RECORD.BYTES)].concat(entries))
}
