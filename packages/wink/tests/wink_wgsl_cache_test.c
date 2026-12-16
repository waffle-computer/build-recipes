/* SPDX-License-Identifier: MIT */
/*
 * wink-wgsl-cache-test: gex's real WGSL cache on Waffle. Corrupt, truncated,
 * mismatched and stale blobs add nothing; a refused cache file is ignored and
 * replaced by a complete blob of this build on the next write.
 */
#define _DEFAULT_SOURCE
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "wink_waffle.h"

#ifndef WINK_BUILD_ID
#error "WINK_BUILD_ID must match the libwink.a under test"
#endif

/* gex_wgpu_tint.cpp */
char *gex_wgpu_spirv_to_wgsl(const uint32_t *words, size_t word_count, char **error_out);

#define CHECK(cond, msg)                                                         \
    do {                                                                         \
        if (!(cond)) {                                                           \
            fprintf(stderr, "WINK_WGSL_CACHE_TEST_FAIL %s:%d: %s\n", __FILE__, \
                    __LINE__, (msg));                                            \
            exit(1);                                                             \
        }                                                                        \
    } while (0)

/* gex's blob layout: magic, build id length, build id, then per entry two
 * 64-bit key halves, a 32-bit WGSL length and the WGSL. */
enum {
    GEX_MAGIC_BYTES = 8,
    GEX_ID_LEN_BYTES = 4,
    GEX_ENTRY_KEY_BYTES = 16,
    GEX_ENTRY_LEN_BYTES = 4,
    GEX_ENTRY_LEN_HIGH_BYTE = 3,
    GEX_REFUSED = -1,
    SPIRV_LOCAL_SIZE_X_WORD = 19,
    TEST_PATH_MAX = 4096
};

static const uint64_t k_caps_hash = 0x5eedull;
static const char k_tmp_dir[] = "/tmp";
static const char k_cache_home[] = "/tmp/wink-wgsl-cache-test";
static const char k_stale_build_id[] = "waffle-wink-tint-cdda346c";

/* spirv-as: a GLCompute "main" with LocalSize 1 1 1 that only returns. */
static const uint32_t k_compute_spirv[] = {
    0x07230203u, 0x00010000u, 0x00000000u, 0x00000005u, 0x00000000u,
    0x00020011u, 0x00000001u, 0x0003000eu, 0x00000000u, 0x00000001u,
    0x0005000fu, 0x00000005u, 0x00000001u, 0x6e69616du, 0x00000000u,
    0x00060010u, 0x00000001u, 0x00000011u, 0x00000001u, 0x00000001u,
    0x00000001u, 0x00020013u, 0x00000002u, 0x00030021u, 0x00000003u,
    0x00000002u, 0x00050036u, 0x00000002u, 0x00000001u, 0x00000000u,
    0x00000003u, 0x000200f8u, 0x00000004u, 0x000100fdu, 0x00010038u
};

enum { COMPUTE_SPIRV_WORDS = sizeof(k_compute_spirv) / sizeof(k_compute_spirv[0]) };

static void stats(uint32_t *out) {
    gex_wgsl_cache_stats(out);
}

static void translate_local_size(uint32_t x) {
    uint32_t words[COMPUTE_SPIRV_WORDS];
    memcpy(words, k_compute_spirv, sizeof(words));
    words[SPIRV_LOCAL_SIZE_X_WORD] = x;
    char *error = NULL;
    char *wgsl = gex_wgpu_spirv_to_wgsl(words, COMPUTE_SPIRV_WORDS, &error);
    CHECK(wgsl != NULL, error != NULL ? error : "Tint translation failed");
    free(wgsl);
    free(error);
}

static uint32_t header_bytes(uint32_t id_len) {
    return GEX_MAGIC_BYTES + GEX_ID_LEN_BYTES + id_len;
}

static uint32_t build_id_len(void) {
    return (uint32_t)sizeof(WINK_BUILD_ID);
}

/* Entries in a blob of this build, or -1 if its framing is wrong. */
static int count_entries(const uint8_t *blob, uint32_t len) {
    int count = 0;
    for (uint32_t at = header_bytes(build_id_len()); at < len; ++count) {
        uint32_t n = 0u;
        if (len - at < GEX_ENTRY_KEY_BYTES + GEX_ENTRY_LEN_BYTES) return GEX_REFUSED;
        memcpy(&n, blob + at + GEX_ENTRY_KEY_BYTES, sizeof(n));
        at += GEX_ENTRY_KEY_BYTES + GEX_ENTRY_LEN_BYTES;
        if (len - at < n) return GEX_REFUSED;
        at += n;
    }
    return count;
}

static uint8_t *copy_blob(const uint8_t *blob, uint32_t len) {
    uint8_t *copy = (uint8_t *)malloc(len);
    CHECK(copy != NULL, "malloc");
    memcpy(copy, blob, len);
    return copy;
}

static void expect_refused(const uint8_t *blob, uint32_t len, const char *what) {
    uint32_t before[WINK_WAFFLE_WGSL_STAT_COUNT];
    uint32_t after[WINK_WAFFLE_WGSL_STAT_COUNT];
    stats(before);
    CHECK(gex_wgsl_cache_load(blob, len) == GEX_REFUSED, what);
    stats(after);
    CHECK(memcmp(before, after, sizeof(before)) == 0, "a refused blob adds nothing");
}

static void expect_mutation_refused(const uint8_t *blob, uint32_t len, uint32_t offset, const char *what) {
    uint8_t *bad = copy_blob(blob, len);
    bad[offset] ^= 0xffu;
    expect_refused(bad, len, what);
    free(bad);
}

/* The same entries under another build's id. */
static void expect_stale_build_refused(const uint8_t *blob, uint32_t len) {
    uint32_t stale_len = (uint32_t)sizeof(k_stale_build_id);
    uint32_t body = len - header_bytes(build_id_len());
    uint32_t total = header_bytes(stale_len) + body;
    uint8_t *stale = (uint8_t *)malloc(total);
    CHECK(stale != NULL, "malloc stale blob");
    memcpy(stale, blob, GEX_MAGIC_BYTES);
    memcpy(stale + GEX_MAGIC_BYTES, &stale_len, sizeof(stale_len));
    memcpy(stale + GEX_MAGIC_BYTES + GEX_ID_LEN_BYTES, k_stale_build_id, stale_len);
    memcpy(stale + header_bytes(stale_len), blob + header_bytes(build_id_len()), body);
    expect_refused(stale, total, "stale build id refused");
    free(stale);
}

static void test_gex_refuses_bad_blobs(void) {
    translate_local_size(1u);
    translate_local_size(1u);
    uint32_t s[WINK_WAFFLE_WGSL_STAT_COUNT];
    stats(s);
    CHECK(s[WINK_WAFFLE_WGSL_STAT_MISSES] == 1u && s[WINK_WAFFLE_WGSL_STAT_HITS] == 1u, "miss then hit");

    uint32_t len = 0u;
    uint8_t *blob = gex_wgsl_cache_dump(0, &len);
    CHECK(blob != NULL, "dump");
    CHECK(count_entries(blob, len) == 1, "dump holds the translated entry");
    CHECK(gex_wgsl_cache_load(blob, len) == 0, "own dump accepted; its entry is already held");

    uint32_t id_at = GEX_MAGIC_BYTES + GEX_ID_LEN_BYTES;
    uint32_t entry_at = header_bytes(build_id_len());
    expect_mutation_refused(blob, len, 0u, "corrupt magic refused");
    expect_mutation_refused(blob, len, GEX_MAGIC_BYTES, "corrupt build id length refused");
    expect_mutation_refused(blob, len, id_at, "mismatched build id refused");
    expect_mutation_refused(blob, len, entry_at + GEX_ENTRY_KEY_BYTES + GEX_ENTRY_LEN_HIGH_BYTE, "corrupt entry length refused");
    expect_stale_build_refused(blob, len);
    expect_refused(blob, len - 1u, "blob truncated inside an entry refused");
    expect_refused(blob, entry_at - 1u, "blob truncated inside the header refused");
    expect_refused(blob, 0u, "empty blob refused");

    uint8_t *other_key = copy_blob(blob, len);
    other_key[entry_at] ^= 0xffu;
    CHECK(gex_wgsl_cache_load(other_key, len) == 1, "a well-formed blob of this build adds its entries");
    free(other_key);
    free(blob);
}

static void cache_file_path(char *out) {
    int n = snprintf(
        out, TEST_PATH_MAX, "%s/wink/wgsl-%s-%016" PRIx64 ".bin", k_cache_home, WINK_BUILD_ID, k_caps_hash
    );
    CHECK(n > 0 && n < TEST_PATH_MAX, "cache path fits");
}

static void write_bytes(const char *path, const void *bytes, size_t len) {
    FILE *f = fopen(path, "wb");
    CHECK(f != NULL, "open cache file for write");
    CHECK(fwrite(bytes, 1u, len, f) == len, "write cache file");
    CHECK(fclose(f) == 0, "close cache file");
}

static uint8_t *read_bytes(const char *path, uint32_t *out_len) {
    FILE *f = fopen(path, "rb");
    CHECK(f != NULL, "open cache file for read");
    CHECK(fseek(f, 0, SEEK_END) == 0, "seek end");
    long size = ftell(f);
    CHECK(size > 0, "cache file not empty");
    CHECK(fseek(f, 0, SEEK_SET) == 0, "seek start");
    uint8_t *bytes = (uint8_t *)malloc((size_t)size);
    CHECK(bytes != NULL, "malloc file");
    CHECK(fread(bytes, 1u, (size_t)size, f) == (size_t)size, "read cache file");
    fclose(f);
    *out_len = (uint32_t)size;
    return bytes;
}

static void test_refused_file_ignored_then_replaced(void) {
    CHECK(setenv("XDG_CACHE_HOME", k_cache_home, 1) == 0, "setenv");
    char dir[TEST_PATH_MAX];
    snprintf(dir, sizeof(dir), "%s/wink", k_cache_home);
    (void)mkdir(k_tmp_dir, 0700);
    CHECK(mkdir(k_cache_home, 0700) == 0 && mkdir(dir, 0700) == 0, "mkdir cache dirs");
    char path[TEST_PATH_MAX];
    cache_file_path(path);
    static const char corrupt[] = "GXWGSL1 but not a blob";
    write_bytes(path, corrupt, sizeof(corrupt));

    uint32_t before[WINK_WAFFLE_WGSL_STAT_COUNT];
    stats(before);
    wink_waffle_wgsl_cache_open(k_caps_hash);
    uint32_t after[WINK_WAFFLE_WGSL_STAT_COUNT];
    stats(after);
    CHECK(after[WINK_WAFFLE_WGSL_STAT_LOADED] == before[WINK_WAFFLE_WGSL_STAT_LOADED], "corrupt file ignored");

    wink_waffle_wgsl_cache_persist();
    uint32_t len = 0u;
    uint8_t *unchanged = read_bytes(path, &len);
    CHECK(len == sizeof(corrupt) && memcmp(unchanged, corrupt, len) == 0, "no misses since open: no write");
    free(unchanged);

    translate_local_size(2u);
    wink_waffle_wgsl_cache_persist();
    uint8_t *written = read_bytes(path, &len);
    stats(after);
    CHECK(count_entries(written, len) == (int)after[WINK_WAFFLE_WGSL_STAT_HELD], "file holds every entry");
    CHECK(gex_wgsl_cache_load(written, len) == 0, "replacement is a blob of this build");
    free(written);
}

int main(void) {
    test_gex_refuses_bad_blobs();
    test_refused_file_ignored_then_replaced();
    uint32_t s[WINK_WAFFLE_WGSL_STAT_COUNT];
    stats(s);
    printf(
        "WINK_WGSL_CACHE_TEST_OK hits=%" PRIu32 " misses=%" PRIu32 " loaded=%" PRIu32 " held=%" PRIu32 "\n",
        s[WINK_WAFFLE_WGSL_STAT_HITS],
        s[WINK_WAFFLE_WGSL_STAT_MISSES],
        s[WINK_WAFFLE_WGSL_STAT_LOADED],
        s[WINK_WAFFLE_WGSL_STAT_HELD]
    );
    return 0;
}
