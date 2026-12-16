/* SPDX-License-Identifier: MIT */
/*
 * Host unit test for src/wink_wgsl_cache.c against a recording gex: cache
 * path resolution, the write rule (only after new misses, every entry, atomic
 * replace) and ignoring files gex refuses. gex's own blob checks are covered
 * by tests/wink_wgsl_cache_test.c on the real library.
 */
#define _DEFAULT_SOURCE
#include <dirent.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "wink_waffle.h"

#define CHECK(cond, msg)                                                       \
    do {                                                                       \
        if (!(cond)) {                                                         \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, (msg));    \
            exit(1);                                                           \
        }                                                                      \
    } while (0)

enum {
    UNIT_PATH_MAX = 4096,
    UNIT_BLOB_MAX = 256,
    UNIT_LOADED_ENTRIES = 3,
    GEX_REFUSED = -1
};

static const uint64_t k_caps_hash = 0xabcull;
static const char k_file_name[] = "wgsl-" WINK_BUILD_ID "-0000000000000abc.bin";
static const char k_accepted_magic[] = "GXFAKE";
static const char k_first_dump[] = "GXFAKE first dump";
static const char k_second_dump[] = "GXFAKE second dump, one more entry";

typedef struct FakeGex {
    uint32_t stats[WINK_WAFFLE_WGSL_STAT_COUNT];
    int load_calls;
    uint8_t last_load[UNIT_BLOB_MAX];
    uint32_t last_load_len;
    int dump_calls;
    int last_only_fresh;
    const char *dump_text;
} FakeGex;

static FakeGex g_gex;

int gex_wgsl_cache_load(const uint8_t *blob, uint32_t len) {
    g_gex.load_calls += 1;
    g_gex.last_load_len = len;
    memcpy(g_gex.last_load, blob, len < UNIT_BLOB_MAX ? len : UNIT_BLOB_MAX);
    size_t magic_len = sizeof(k_accepted_magic) - 1u;
    if (len < magic_len || memcmp(blob, k_accepted_magic, magic_len) != 0) return GEX_REFUSED;
    g_gex.stats[WINK_WAFFLE_WGSL_STAT_LOADED] += UNIT_LOADED_ENTRIES;
    return UNIT_LOADED_ENTRIES;
}

uint8_t *gex_wgsl_cache_dump(int only_fresh, uint32_t *len_out) {
    g_gex.dump_calls += 1;
    g_gex.last_only_fresh = only_fresh;
    size_t len = strlen(g_gex.dump_text);
    uint8_t *blob = (uint8_t *)malloc(len);
    memcpy(blob, g_gex.dump_text, len);
    *len_out = (uint32_t)len;
    return blob;
}

void gex_wgsl_cache_stats(uint32_t *out) {
    memcpy(out, g_gex.stats, sizeof(g_gex.stats));
}

static void reset_gex(void) {
    memset(&g_gex, 0, sizeof(g_gex));
    g_gex.dump_text = k_first_dump;
}

static void add_misses(uint32_t n) {
    g_gex.stats[WINK_WAFFLE_WGSL_STAT_MISSES] += n;
}

static char g_scratch[UNIT_PATH_MAX];

static void join(char *out, const char *a, const char *b) {
    int n = snprintf(out, UNIT_PATH_MAX, "%s/%s", a, b);
    CHECK(n > 0 && n < UNIT_PATH_MAX, "path fits");
}

static void fresh_scratch(void) {
    const char *base = getenv("TMPDIR");
    snprintf(g_scratch, sizeof(g_scratch), "%s/wink-wgsl-cache-XXXXXX", base ? base : "/tmp");
    CHECK(mkdtemp(g_scratch) != NULL, "mkdtemp");
}

static void set_env(const char *xdg, const char *home) {
    if (xdg) setenv("XDG_CACHE_HOME", xdg, 1);
    else unsetenv("XDG_CACHE_HOME");
    if (home) setenv("HOME", home, 1);
    else unsetenv("HOME");
}

static void write_file(const char *path, const char *text) {
    FILE *f = fopen(path, "wb");
    CHECK(f != NULL, "open fixture for write");
    CHECK(fwrite(text, 1u, strlen(text), f) == strlen(text), "write fixture");
    CHECK(fclose(f) == 0, "close fixture");
}

static bool file_equals(const char *path, const char *text) {
    char buf[UNIT_BLOB_MAX];
    FILE *f = fopen(path, "rb");
    if (f == NULL) return false;
    size_t n = fread(buf, 1u, sizeof(buf), f);
    fclose(f);
    return n == strlen(text) && memcmp(buf, text, n) == 0;
}

static bool exists(const char *path) {
    struct stat st;
    return stat(path, &st) == 0;
}

static int count_entries(const char *dir) {
    DIR *d = opendir(dir);
    CHECK(d != NULL, "opendir cache dir");
    int count = 0;
    for (struct dirent *e = readdir(d); e != NULL; e = readdir(d)) {
        if (strcmp(e->d_name, ".") != 0 && strcmp(e->d_name, "..") != 0) ++count;
    }
    closedir(d);
    return count;
}

static void test_no_home_disables_cache(void) {
    reset_gex();
    set_env(NULL, NULL);
    wink_waffle_wgsl_cache_open(k_caps_hash);
    add_misses(2u);
    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.load_calls == 0, "no HOME: nothing loaded");
    CHECK(g_gex.dump_calls == 0, "no HOME: nothing dumped");

    set_env("relative/cache", NULL);
    wink_waffle_wgsl_cache_open(k_caps_hash);
    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.dump_calls == 0, "relative XDG_CACHE_HOME and no HOME: disabled");
}

static void test_cold_run_writes_full_dump_under_home(void) {
    reset_gex();
    fresh_scratch();
    set_env("relative/cache", g_scratch);
    char dir[UNIT_PATH_MAX];
    char path[UNIT_PATH_MAX];
    join(dir, g_scratch, ".cache/wink");
    join(path, dir, k_file_name);

    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 0, "missing file: nothing loaded");
    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.dump_calls == 0, "zero misses: nothing written");
    CHECK(!exists(dir), "zero misses: no directory created");

    add_misses(4u);
    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.dump_calls == 1, "misses: one dump");
    CHECK(g_gex.last_only_fresh == 0, "dump holds every entry, not only this run's");
    CHECK(file_equals(path, k_first_dump), "relative XDG ignored: written under $HOME/.cache/wink");
    CHECK(count_entries(dir) == 1, "no temp file left beside the cache");

    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.dump_calls == 1, "no new misses since the write: nothing written");
}

static void test_warm_run_rewrites_only_after_new_misses(void) {
    reset_gex();
    fresh_scratch();
    char xdg[UNIT_PATH_MAX];
    char dir[UNIT_PATH_MAX];
    char path[UNIT_PATH_MAX];
    join(xdg, g_scratch, "nested/xdg");
    join(dir, xdg, "wink");
    join(path, dir, k_file_name);
    set_env(xdg, "/nonexistent-home");

    add_misses(1u);
    wink_waffle_wgsl_cache_open(k_caps_hash);
    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.dump_calls == 0, "misses before open are not this file's");
    add_misses(1u);
    wink_waffle_wgsl_cache_persist();
    CHECK(file_equals(path, k_first_dump), "XDG_CACHE_HOME created with parents");

    reset_gex();
    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 1, "warm: file handed to gex");
    CHECK(g_gex.last_load_len == strlen(k_first_dump), "warm: whole file handed to gex");
    CHECK(memcmp(g_gex.last_load, k_first_dump, strlen(k_first_dump)) == 0, "warm: bytes verbatim");

    struct stat before;
    CHECK(stat(path, &before) == 0, "stat before");
    wink_waffle_wgsl_cache_persist();
    struct stat after;
    CHECK(stat(path, &after) == 0, "stat after");
    CHECK(g_gex.dump_calls == 0, "warm run, zero misses: no dump");
    CHECK(before.st_ino == after.st_ino && before.st_mtime == after.st_mtime, "file untouched");

    g_gex.dump_text = k_second_dump;
    add_misses(1u);
    wink_waffle_wgsl_cache_persist();
    struct stat replaced;
    CHECK(stat(path, &replaced) == 0, "stat replaced");
    CHECK(file_equals(path, k_second_dump), "one new miss: full dump replaces the file");
    CHECK(replaced.st_ino != before.st_ino, "replaced by rename, not rewritten in place");
    CHECK(count_entries(dir) == 1, "no temp file left after replace");
}

static void test_refused_or_unreadable_files_are_ignored_then_replaced(void) {
    reset_gex();
    fresh_scratch();
    char dir[UNIT_PATH_MAX];
    char path[UNIT_PATH_MAX];
    join(dir, g_scratch, "wink");
    join(path, dir, k_file_name);
    set_env(g_scratch, NULL);
    CHECK(mkdir(dir, 0700) == 0, "mkdir cache dir");

    write_file(path, "corrupt or another build's blob");
    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 1, "refused blob still offered to gex");
    CHECK(g_gex.stats[WINK_WAFFLE_WGSL_STAT_LOADED] == 0, "refused blob adds nothing");
    add_misses(1u);
    wink_waffle_wgsl_cache_persist();
    CHECK(file_equals(path, k_first_dump), "refused blob replaced by the next write");

    reset_gex();
    write_file(path, "");
    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 0, "empty file ignored");

    CHECK(unlink(path) == 0, "remove file");
    CHECK(mkdir(path, 0700) == 0, "directory where the file goes");
    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 0, "directory ignored");
    add_misses(1u);
    wink_waffle_wgsl_cache_persist();
    CHECK(count_entries(dir) == 1, "failed replace leaves no temp file");
}

static void test_symlinks_oversized_files_and_close(void) {
    reset_gex();
    fresh_scratch();
    char dir[UNIT_PATH_MAX];
    char path[UNIT_PATH_MAX];
    char target[UNIT_PATH_MAX];
    join(dir, g_scratch, "wink");
    join(path, dir, k_file_name);
    join(target, g_scratch, "elsewhere.bin");
    set_env(g_scratch, NULL);
    CHECK(mkdir(dir, 0700) == 0, "mkdir cache dir");

    write_file(target, k_first_dump);
    CHECK(symlink(target, path) == 0, "symlink at the cache path");
    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 0, "symlink not followed");
    CHECK(unlink(path) == 0, "remove symlink");

    write_file(path, k_first_dump);
    setenv("GEX_WGSL_CACHE_BYTES", "4", 1);
    wink_waffle_wgsl_cache_open(k_caps_hash);
    unsetenv("GEX_WGSL_CACHE_BYTES");
    CHECK(g_gex.load_calls == 0, "file over twice gex's budget ignored");
    wink_waffle_wgsl_cache_open(k_caps_hash);
    CHECK(g_gex.load_calls == 1, "file within the default budget loaded");

    wink_waffle_wgsl_cache_close();
    add_misses(1u);
    wink_waffle_wgsl_cache_persist();
    CHECK(g_gex.dump_calls == 0, "closed: nothing written");
}

int main(void) {
    test_no_home_disables_cache();
    test_cold_run_writes_full_dump_under_home();
    test_warm_run_rewrites_only_after_new_misses();
    test_refused_or_unreadable_files_are_ignored_then_replaced();
    test_symlinks_oversized_files_and_close();
    printf("WINK_WGSL_CACHE_UNIT_OK\n");
    return 0;
}
