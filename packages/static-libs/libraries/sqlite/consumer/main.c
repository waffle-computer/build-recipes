/*
 * One database used the ways a downstream program uses it, one command per process:
 *
 *   consumer info               prints the version, default VFS and threading mode
 *   consumer create <db>        creates a counter
 *   consumer add <db> <n>       adds n to it in n transactions
 *   consumer threads <db> <n>   the same from four threads sharing one connection
 *   consumer crash <db>         exits inside a transaction whose pages reached the file
 *   consumer wal <db>           asks for write-ahead logging, then exits without closing
 *   consumer count <db>         checks integrity and prints the counter
 *   consumer features           exercises the optional SQL features
 *   consumer patterns           matches the longest LIKE and GLOB patterns, and longer ones
 *   consumer patterns thread    the same from a second thread
 */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <sqlite3.h>

enum { BUSY_TIMEOUT_MS = 60000, THREADS = 4, CRASH_STATUS = 3, USAGE_STATUS = 2 };

static const char INCREMENT[] = "UPDATE counter SET value = value + 1";

static void check(sqlite3* db, int code, const char* what) {
  if (code == SQLITE_OK) return;
  fprintf(stderr, "%s: %s (code %d, errno %d)\n", what,
          db ? sqlite3_errmsg(db) : sqlite3_errstr(code), sqlite3_extended_errcode(db),
          sqlite3_system_errno(db));
  exit(1);
}

static void execute(sqlite3* db, const char* sql) {
  check(db, sqlite3_exec(db, sql, NULL, NULL, NULL), sql);
}

static sqlite3* open_database(const char* path) {
  sqlite3* db = NULL;
  check(db, sqlite3_open(path, &db), path);
  check(db, sqlite3_busy_timeout(db, BUSY_TIMEOUT_MS), "busy timeout");
  return db;
}

static void print_text(sqlite3* db, const char* sql) {
  sqlite3_stmt* statement = NULL;
  check(db, sqlite3_prepare_v2(db, sql, -1, &statement, NULL), sql);
  while (sqlite3_step(statement) == SQLITE_ROW) {
    printf("%s\n", (const char*)sqlite3_column_text(statement, 0));
  }
  check(db, sqlite3_finalize(statement), sql);
}

/* Reads, then writes back in a second statement, so a lost lock loses an increment. */
static void add(const char* path, int count) {
  sqlite3* db = open_database(path);
  for (int index = 0; index < count; ++index) {
    execute(db, "BEGIN IMMEDIATE");
    execute(db, "CREATE TEMP TABLE seen AS SELECT value FROM counter");
    execute(db, "UPDATE counter SET value = (SELECT value FROM seen) + 1");
    execute(db, "DROP TABLE seen");
    execute(db, "COMMIT");
  }
  check(db, sqlite3_close(db), "close");
}

struct share {
  sqlite3* db;
  int count;
};

static void* add_shared(void* argument) {
  const struct share* share = argument;
  for (int index = 0; index < share->count; ++index) execute(share->db, INCREMENT);
  return NULL;
}

static void add_from_threads(const char* path, int count) {
  struct share share = {open_database(path), count};
  pthread_t threads[THREADS];
  for (int index = 0; index < THREADS; ++index) {
    if (pthread_create(&threads[index], NULL, add_shared, &share)) exit(1);
  }
  for (int index = 0; index < THREADS; ++index) pthread_join(threads[index], NULL);
  check(share.db, sqlite3_close(share.db), "close");
}

/* A one-page cache makes SQLite write changed pages to the file before the commit. */
static void crash(const char* path) {
  sqlite3* db = open_database(path);
  execute(db, "PRAGMA cache_size = 1");
  execute(db, "BEGIN IMMEDIATE");
  execute(db, "UPDATE counter SET value = -1");
  execute(db,
          "CREATE TABLE filler AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n"
          " WHERE i < 2000) SELECT i, hex(randomblob(64)) AS text FROM n");
  _exit(CRASH_STATUS);
}

/* Exclusive locking is the one way to write-ahead logging without shared memory. */
static void request_wal(const char* path) {
  sqlite3* db = open_database(path);
  execute(db, "PRAGMA locking_mode = EXCLUSIVE");
  print_text(db, "PRAGMA journal_mode = WAL");
  execute(db, INCREMENT);
  fflush(stdout);
  _exit(CRASH_STATUS);
}

static void print_count(const char* path) {
  sqlite3* db = open_database(path);
  print_text(db, "PRAGMA integrity_check");
  print_text(db, "SELECT value FROM counter");
  check(db, sqlite3_close(db), "close");
}

static void print_info(void) {
  printf("%s %s %d\n", sqlite3_libversion(), sqlite3_vfs_find(NULL)->zName, sqlite3_threadsafe());
}

static void print_features(void) {
  sqlite3* db = open_database(":memory:");
  execute(db, "CREATE VIRTUAL TABLE note4 USING fts4(body)");
  execute(db, "CREATE VIRTUAL TABLE note5 USING fts5(body)");
  execute(db, "CREATE VIRTUAL TABLE area USING rtree(id, x0, x1)");
  execute(db, "INSERT INTO note4 VALUES ('a waffle iron'), ('a frying pan')");
  execute(db, "INSERT INTO note5 SELECT body FROM note4");
  execute(db, "INSERT INTO area VALUES (1, 0, 2), (2, 5, 9)");
  print_text(db, "SELECT body FROM note4 WHERE note4 MATCH '(iron OR steel) AND waffle'");
  print_text(db, "SELECT body FROM note5 WHERE note5 MATCH 'frying'");
  print_text(db, "SELECT id FROM area WHERE x0 <= 6 AND x1 >= 6");
  print_text(db, "SELECT json_extract('{\"a\":[1,2]}', '$.a[1]') + log2(8)");
  check(db, sqlite3_close(db), "close");
}

/* Each pair of a wildcard and a letter takes one level of recursion. */
static void match_pairs(sqlite3* db, const char* operator, char wildcard, int pairs) {
  char* text = malloc(pairs + 1);
  char* pattern = malloc(2 * pairs + 1);
  if (!text || !pattern) exit(1);
  for (int index = 0; index < pairs; ++index) {
    text[index] = pattern[2 * index + 1] = 'a';
    pattern[2 * index] = wildcard;
  }
  text[pairs] = pattern[2 * pairs] = 0;
  char* sql = sqlite3_mprintf("SELECT %Q %s %Q", text, operator, pattern);
  sqlite3_stmt* statement = NULL;
  check(db, sqlite3_prepare_v2(db, sql, -1, &statement, NULL), operator);
  const int matched = sqlite3_step(statement) == SQLITE_ROW;
  printf("%s %d %s\n", operator, 2 * pairs,
         matched ? (const char*)sqlite3_column_text(statement, 0) : sqlite3_errmsg(db));
  sqlite3_finalize(statement);
  sqlite3_free(sql);
  free(pattern);
  free(text);
}

static void* match_patterns(void* argument) {
  sqlite3* db = open_database(":memory:");
  const int pairs[] = {1024, 1025, 25000};
  for (int index = 0; index < 3; ++index) {
    match_pairs(db, "LIKE", '%', pairs[index]);
    match_pairs(db, "GLOB", '*', pairs[index]);
  }
  check(db, sqlite3_close(db), "close");
  return argument;
}

static void match_from_thread(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, match_patterns, NULL)) exit(1);
  pthread_join(thread, NULL);
}

int main(int argc, char** argv) {
  const char* command = argc > 1 ? argv[1] : "";
  const char* path = argc > 2 ? argv[2] : NULL;
  const int count = argc > 3 ? atoi(argv[3]) : 0;
  if (!strcmp(command, "info")) return print_info(), 0;
  if (!strcmp(command, "features")) return print_features(), 0;
  if (!strcmp(command, "patterns") && path) return match_from_thread(), 0;
  if (!strcmp(command, "patterns")) return match_patterns(NULL), 0;
  if (!path) return USAGE_STATUS;
  if (!strcmp(command, "create")) {
    sqlite3* db = open_database(path);
    execute(db, "CREATE TABLE counter(value INTEGER NOT NULL)");
    execute(db, "INSERT INTO counter VALUES (0)");
    return sqlite3_close(db);
  }
  if (!strcmp(command, "add")) return add(path, count), 0;
  if (!strcmp(command, "threads")) return add_from_threads(path, count), 0;
  if (!strcmp(command, "count")) return print_count(path), 0;
  if (!strcmp(command, "crash")) crash(path);
  if (!strcmp(command, "wal")) request_wal(path);
  return USAGE_STATUS;
}
