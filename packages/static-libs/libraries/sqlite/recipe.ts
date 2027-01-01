import type { StaticLibraryRecipe } from "../../scripts/recipe.ts"

/**
 * The amalgamation, built by patches/cmake-build.patch. SQLite's WASI defaults assume a platform
 * without file locks or threads: it guards a database with a `.lock` directory, which a killed
 * process leaves behind, and drops its mutexes. Waffle has `fcntl` record locks, so the recipe
 * selects the ordinary Unix VFS, and keeps the mutexes for threaded programs.
 *
 * Write-ahead logging needs shared memory, which SQLite leaves out on WASI. One connection could
 * still turn it on with exclusive locking, and if that process dies, no ordinary connection can
 * open the database. The recipe leaves write-ahead logging out altogether. SQLite does not promise
 * that its `SQLITE_OMIT_*` options work with the amalgamation, because some change the files that
 * are generated for it. `SQLITE_OMIT_WAL` does not: in 3.55.0 the grammar, the keyword table and the
 * opcode script never mention it, and the pragma table checks it when it is compiled. Check that
 * again when the pin changes.
 *
 * `LIKE` and `GLOB` recurse once per wildcard, on the JavaScript engine's stack, which a program can
 * neither measure nor enlarge. With SQLite's default of 50,000 bytes, Python died at 5,022 pairs of a
 * wildcard and a letter in Chromium, 7,307 in Firefox and 20,937 in Bun. 2,048 bytes allow 1,024
 * pairs, a fifth of what worked in Chromium, and longer patterns are an ordinary SQL error. SQLite's
 * other limits hold in every engine.
 *
 * The features match CPython's macOS installer, plus the SQL math functions that SQLite's own
 * configure script enables by default.
 */
export default {
  cmakeOptions: ({ threaded }) => [
    `-DSQLITE_OPTIONS=${[
      `SQLITE_THREADSAFE=${threaded ? 1 : 0}`,
      'SQLITE_DEFAULT_UNIX_VFS="unix"',
      "SQLITE_ENABLE_FTS3_PARENTHESIS",
      "SQLITE_ENABLE_FTS4",
      "SQLITE_ENABLE_FTS5",
      "SQLITE_ENABLE_MATH_FUNCTIONS",
      "SQLITE_ENABLE_RTREE",
      "SQLITE_MAX_LIKE_PATTERN_LENGTH=2048",
      "SQLITE_OMIT_WAL",
    ].join(";")}`,
  ],
  libraryTargets: ["sqlite3"],
  outputs: ["lib/libsqlite3.a", "include/sqlite3.h", "include/sqlite3ext.h"],
  fileLocks: true,
  consumer: true,
} satisfies StaticLibraryRecipe
