/* SPDX-License-Identifier: MIT */
/*
 * Persistent WGSL cache for Wink on Waffle. gex keeps Tint's SPIR-V to WGSL
 * answers in memory; this file loads them from
 * $XDG_CACHE_HOME/wink/wgsl-<build id>-<caps hash>.bin when the device is
 * acquired and writes them back when the last GL context is destroyed. The
 * blob format and its magic, build id and framing checks belong to gex: a blob
 * gex refuses adds nothing and is replaced by the next write.
 *
 * Every entry point runs on the thread that owns Wink's driver (wink_init and
 * wink_context_destroy both run there), so the state below needs no lock.
 */
#define _DEFAULT_SOURCE
#include "wink_waffle.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef WINK_BUILD_ID
#error "WINK_BUILD_ID must name the Wink/Tint build that produced the WGSL"
#endif

enum {
    WGSL_CACHE_PATH_MAX = 4096,
    WGSL_CACHE_TMP_NONCE_BYTES = 8,
    /* gex_wgsl_cache_dump's only_fresh: a dump of only this run's entries
     * would replace the whole cache with them. */
    WGSL_CACHE_DUMP_EVERY_ENTRY = 0,
    /* A blob is the WGSL plus a 20-byte head per entry: allow twice the budget. */
    WGSL_CACHE_FILE_BUDGET_FACTOR = 2
};

/* gex_wgpu_tint.cpp's default budget and the variable that overrides it. */
static const uint64_t k_gex_default_budget_bytes = 32ull << 20;
static const char k_gex_budget_env[] = "GEX_WGSL_CACHE_BYTES";

static const mode_t k_cache_dir_mode = 0700;
static const mode_t k_cache_file_mode = 0600;
static const char k_cache_subdir[] = "wink";
static const char k_home_cache_dir[] = ".cache";

typedef struct WgslCacheFile {
    bool enabled;
    char dir[WGSL_CACHE_PATH_MAX];
    char path[WGSL_CACHE_PATH_MAX];
    /* gex's miss count when the file was last read or written. */
    uint32_t synced_misses;
} WgslCacheFile;

static WgslCacheFile g_cache;

static bool is_absolute(const char *path) {
    return path != NULL && path[0] == '/';
}

/* XDG Base Directory: a relative or empty XDG_CACHE_HOME is ignored. */
static bool resolve_cache_dir(char *out, size_t cap) {
    const char *xdg = getenv("XDG_CACHE_HOME");
    int n = -1;
    if (is_absolute(xdg)) {
        n = snprintf(out, cap, "%s/%s", xdg, k_cache_subdir);
    } else {
        const char *home = getenv("HOME");
        if (!is_absolute(home)) return false;
        n = snprintf(out, cap, "%s/%s/%s", home, k_home_cache_dir, k_cache_subdir);
    }
    return n > 0 && (size_t)n < cap;
}

static bool is_dir(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

/* Existing directories are never passed to mkdir: a read-only ancestor
 * reports EROFS or EACCES before EEXIST. */
static bool make_dir(const char *path) {
    if (is_dir(path)) return true;
    if (mkdir(path, k_cache_dir_mode) == 0) return true;
    return errno == EEXIST && is_dir(path);
}

/* mkdir -p: XDG asks for missing cache directories to be created. */
static bool make_dirs(const char *dir) {
    char partial[WGSL_CACHE_PATH_MAX];
    size_t len = strlen(dir);
    if (len >= sizeof(partial)) return false;
    memcpy(partial, dir, len + 1u);
    for (size_t i = 1u; i < len; ++i) {
        if (partial[i] != '/') continue;
        partial[i] = '\0';
        bool ok = make_dir(partial);
        partial[i] = '/';
        if (!ok) return false;
    }
    return make_dir(partial);
}

/* Larger files are ignored: wasm linear memory never shrinks once grown. */
static uint64_t max_file_bytes(void) {
    const char *env = getenv(k_gex_budget_env);
    uint64_t budget = (env != NULL && env[0] != '\0')
        ? (uint64_t)strtoull(env, NULL, 0)
        : k_gex_default_budget_bytes;
    uint64_t max = budget * WGSL_CACHE_FILE_BUDGET_FACTOR;
    return max < UINT32_MAX ? max : UINT32_MAX;
}

static bool read_whole_file(int fd, uint8_t **out_bytes, uint32_t *out_len) {
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) return false;
    if (st.st_size <= 0 || (uint64_t)st.st_size > max_file_bytes()) return false;
    uint32_t len = (uint32_t)st.st_size;
    uint8_t *bytes = (uint8_t *)malloc(len);
    if (bytes == NULL) return false;
    uint32_t got = 0u;
    while (got < len) {
        ssize_t n = read(fd, bytes + got, len - got);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        got += (uint32_t)n;
    }
    if (got != len) {
        free(bytes);
        return false;
    }
    *out_bytes = bytes;
    *out_len = len;
    return true;
}

static void load_cache_file(const char *path) {
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return;
    uint8_t *blob = NULL;
    uint32_t len = 0u;
    bool read_ok = read_whole_file(fd, &blob, &len);
    close(fd);
    if (!read_ok || gex_wgsl_cache_load(blob, len) < 0) {
        fprintf(stderr, "wink: ignoring WGSL cache %s\n", path);
    }
    free(blob);
}

static uint32_t current_misses(void) {
    uint32_t stats[WINK_WAFFLE_WGSL_STAT_COUNT];
    gex_wgsl_cache_stats(stats);
    return stats[WINK_WAFFLE_WGSL_STAT_MISSES];
}

void wink_waffle_wgsl_cache_open(uint64_t caps_hash) {
    g_cache.enabled = false;
    if (!resolve_cache_dir(g_cache.dir, sizeof(g_cache.dir))) return;
    int n = snprintf(
        g_cache.path,
        sizeof(g_cache.path),
        "%s/wgsl-%s-%016" PRIx64 ".bin",
        g_cache.dir,
        WINK_BUILD_ID,
        caps_hash
    );
    if (n <= 0 || (size_t)n >= sizeof(g_cache.path)) return;
    g_cache.enabled = true;
    load_cache_file(g_cache.path);
    g_cache.synced_misses = current_misses();
}

void wink_waffle_wgsl_cache_close(void) {
    g_cache.enabled = false;
}

static bool write_all(int fd, const uint8_t *bytes, uint32_t len) {
    uint32_t put = 0u;
    while (put < len) {
        ssize_t n = write(fd, bytes + put, len - put);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        put += (uint32_t)n;
    }
    return true;
}

/* A unique sibling, so two writers never share a temp file and each rename
 * installs a complete blob: the last writer wins. */
static int create_temp_sibling(const char *path, char *out_tmp, size_t cap) {
    uint8_t nonce[WGSL_CACHE_TMP_NONCE_BYTES];
    if (getentropy(nonce, sizeof(nonce)) != 0) return -1;
    uint64_t tag = 0u;
    memcpy(&tag, nonce, sizeof(tag));
    int n = snprintf(out_tmp, cap, "%s.%016" PRIx64 ".tmp", path, tag);
    if (n <= 0 || (size_t)n >= cap) return -1;
    return open(out_tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, k_cache_file_mode);
}

static bool replace_file(const char *path, const uint8_t *bytes, uint32_t len) {
    char tmp[WGSL_CACHE_PATH_MAX];
    int fd = create_temp_sibling(path, tmp, sizeof(tmp));
    if (fd < 0) return false;
    bool written = write_all(fd, bytes, len);
    bool closed = close(fd) == 0;
    if (written && closed && rename(tmp, path) == 0) return true;
    int err = errno;
    unlink(tmp);
    errno = err;
    return false;
}

void wink_waffle_wgsl_cache_persist(void) {
    if (!g_cache.enabled) return;
    uint32_t misses = current_misses();
    if (misses == g_cache.synced_misses) return;
    uint32_t len = 0u;
    uint8_t *blob = gex_wgsl_cache_dump(WGSL_CACHE_DUMP_EVERY_ENTRY, &len);
    if (blob == NULL) return;
    bool ok = make_dirs(g_cache.dir) && replace_file(g_cache.path, blob, len);
    int err = errno;
    free(blob);
    if (!ok) {
        fprintf(stderr, "wink: could not write WGSL cache %s: %s\n", g_cache.path, strerror(err));
        return;
    }
    g_cache.synced_misses = misses;
}
