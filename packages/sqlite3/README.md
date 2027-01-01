# sqlite3

The command-line shell of [SQLite](https://sqlite.org) 3.55.0, unmodified, as `/usr/bin/sqlite3`.

```sh
sqlite3 shop.db ".import --csv orders.csv orders" "SELECT city, sum(price) FROM orders GROUP BY city"
sqlite3 -json shop.db "SELECT * FROM orders LIMIT 3"
sqlite3 shop.db .dump > shop.sql
```

It has what SQLite's own `configure` switches on (FTS4, R-tree, math functions, percentiles, `dbstat`) and what Linux distributions add: FTS5 and column metadata. [`scripts/options.ts`](scripts/options.ts) lists every option.

Several processes can use one database. They exclude each other with `fcntl` locks, and the next one to open a database rolls back what a killed writer left half done.

## Differences from Linux

- **Write-ahead log.** Processes can't share memory for its index, so `PRAGMA journal_mode=wal` answers `delete` and the database keeps its rollback journal. [Opening a database in WAL mode](#opening-a-database-in-wal-mode) tells how to convert one that comes from elsewhere.
- **Long patterns.** `LIKE` and `GLOB` take patterns of up to 2,048 bytes, against 50,000 on Linux, and answer `LIKE or GLOB pattern too complex` to longer ones, even with few wildcards. SQLite can recurse once per wildcard, and thousands of them exhaust a browser's stack.
- **Journal permissions.** SQLite doesn't copy the database's mode and owner to its journal on WASI. With a umask of `022`, a database with mode `0666` gets a journal with mode `0644`, where Linux gives it `0666`.
- **Pipes to commands.** SQLite leaves them out of every WASI build: `.output |command` and `.import "|command"` say so. `.shell` works when a shell is installed.
- **`.timer`** shows elapsed time as user time.
- **`.archive`** needs zlib and **`.load`** needs `dlopen`. Neither is in this build.
- **`.sqliterc`** is read from `HOME`. Linux takes the home folder from the user database.
- **Line editing** needs a library outside SQLite, so a terminal offers its own: Backspace and Ctrl-U, with no history.

## Opening a database in WAL mode

A database stays in WAL mode after the program that chose it has ended. The shell then answers `unable to open database file (14)` to a query, while `.tables` prints nothing and exits with 0. Python's `sqlite3` module says `file is not a database`.

One process alone can use such a database, and convert it. Close every other connection, keep the `-wal` file beside the database, and run

```sh
sqlite3 shop.db 'PRAGMA locking_mode=exclusive; PRAGMA journal_mode=delete;'
```

## Build and test

```sh
bun scripts/build-family.ts sqlite3
```

`tests/linux-recording.json` holds what the same version answers on Linux. After changing `tests/linux-cases.ts`, the options or the version, record it again from the repository root:

```sh
bun run --cwd packages/sqlite3 build:native
bun scripts/record-linux-cases.ts packages/sqlite3/tests/linux-cases.ts packages/sqlite3/tests/linux-recording.json ARCHIVE_SHA256 sqlite3=packages/sqlite3/.build/native/sqlite3
```

After a new version, also run `bun scripts/record-compiled-sources.ts sqlite3 sqlite3:build`.
