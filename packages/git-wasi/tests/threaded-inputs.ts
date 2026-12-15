export const EntryMask = { EMPTY: "empty", PIPE: "pipe", BOTH: "both" } as const
export type EntryMaskValue = (typeof EntryMask)[keyof typeof EntryMask]
export const FILTER_FILES = {
  "small.txt": "alpha\n",
  "big.txt": "a long line across the pipe\n".repeat(8192),
} as const
export const ATTRIBUTES = "*.txt filter=fixture\n"
export const FILTER_CONFIG = [
  "-c",
  "filter.fixture.clean=clean-fixture",
  "-c",
  "filter.fixture.smudge=smudge-fixture",
  "-c",
  "filter.fixture.required=true",
]
export const CLONE_ARGS = [
  "-c",
  "pack.threads=2",
  "-c",
  "index.threads=2",
  "clone",
  "-q",
  "--no-local",
  "/repo/origin/.git",
  "/repo/clone",
]
export const FETCH_ARGS = ["fetch", "-q", "origin"]
