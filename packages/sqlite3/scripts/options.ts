/** What upstream's own `configure` gives the shell, without the libraries that Waffle lacks. */
const UPSTREAM_OPTIONS = [
  "SQLITE_DQS=0",
  "SQLITE_ENABLE_BYTECODE_VTAB",
  "SQLITE_ENABLE_DBPAGE_VTAB",
  "SQLITE_ENABLE_DBSTAT_VTAB",
  "SQLITE_ENABLE_EXPLAIN_COMMENTS",
  "SQLITE_ENABLE_FTS4",
  "SQLITE_ENABLE_MATH_FUNCTIONS",
  "SQLITE_ENABLE_OFFSET_SQL_FUNC",
  "SQLITE_ENABLE_PERCENTILE",
  "SQLITE_ENABLE_RTREE",
  "SQLITE_ENABLE_STMTVTAB",
  "SQLITE_ENABLE_UNKNOWN_SQL_FUNCTION",
  "SQLITE_STRICT_SUBTYPE=1",
]

/** What Debian and Arch add. */
const DISTRIBUTION_OPTIONS = [
  "SQLITE_ENABLE_COLUMN_METADATA",
  "SQLITE_ENABLE_FTS3_PARENTHESIS",
  "SQLITE_ENABLE_FTS5",
]

/** The shell runs in one thread, and Waffle has neither `dlopen` nor a file as memory. `pread` saves a seek for every page. */
const PLATFORM_OPTIONS = [
  "SQLITE_THREADSAFE=0",
  "SQLITE_OMIT_LOAD_EXTENSION",
  "SQLITE_MAX_MMAP_SIZE=0",
  // LIKE and GLOB can recurse once per wildcard and exhaust the browser's stack.
  "SQLITE_MAX_LIKE_PATTERN_LENGTH=2048",
  "HAVE_FDATASYNC=1",
  "HAVE_PREAD=1",
  "HAVE_PWRITE=1",
]

const definitions = (options: readonly string[]) => options.map((option) => `-D${option}`)

/** The program that the cases are recorded with on Linux has these too. */
export const sharedDefinitions = definitions(
  UPSTREAM_OPTIONS.concat(DISTRIBUTION_OPTIONS, PLATFORM_OPTIONS),
)

/**
 * SQLite takes every WASI for a platform without file locks and guards a database with a `.lock`
 * folder, which a killed process leaves behind. Waffle has the record locks of `fcntl`.
 */
export const wasiDefinitions = sharedDefinitions.concat(
  definitions(['SQLITE_DEFAULT_UNIX_VFS="unix"']),
)
