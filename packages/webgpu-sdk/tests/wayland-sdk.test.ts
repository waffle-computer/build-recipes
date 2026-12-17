import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import {
  ALL_WASI_TARGETS,
  buildWaylandSdk,
  type PreparedWaylandSdk,
  type WaylandSdkTargetLibs,
} from "../scripts/build-wayland-sdk.ts"
import { ensureWasiSysrootConfig } from "../scripts/offline-sysroot.ts"

setDefaultTimeout(300_000)

const PKG_CONFIG_MODULES = ["wayland-client", "wayland-cursor", "xkbcommon"] as const
const NM_MAX_BUFFER_BYTES = 64 * 1024 * 1024

const ARCHIVE_ENTRY_POINTS: readonly {
  readonly archive: keyof Pick<
    WaylandSdkTargetLibs,
    "waylandClientLib" | "waylandCursorLib" | "xkbcommonLib"
  >
  readonly symbols: readonly string[]
}[] = [
  { archive: "waylandClientLib", symbols: ["wl_display_connect", "wl_proxy_marshal_flags"] },
  { archive: "waylandCursorLib", symbols: ["wl_cursor_theme_load", "wl_cursor_image_get_buffer"] },
  { archive: "xkbcommonLib", symbols: ["xkb_context_new", "xkb_keymap_new_from_string"] },
]

const PUBLIC_HEADERS = [
  "wayland-client.h",
  "wayland-client-protocol.h",
  "wayland-cursor.h",
  "xkbcommon/xkbcommon.h",
  "xkbcommon/xkbcommon-keysyms.h",
] as const

let sdk: PreparedWaylandSdk

beforeAll(async () => {
  sdk = await buildWaylandSdk(ALL_WASI_TARGETS)
})

function targetLibs(target: (typeof ALL_WASI_TARGETS)[number]): WaylandSdkTargetLibs {
  const libs = sdk.targets[target]
  assert.ok(libs, `Wayland SDK did not build archives for ${target}`)
  return libs
}

function definedSymbols(archivePath: string, target: (typeof ALL_WASI_TARGETS)[number]): string {
  const { cfg } = ensureWasiSysrootConfig({ target, cpp: false })
  return execFileSync(join(cfg.sdk, "bin/llvm-nm"), ["--defined-only", archivePath], {
    encoding: "utf8",
    maxBuffer: NM_MAX_BUFFER_BYTES,
  })
}

describe("Waffle Wayland SDK client libraries", () => {
  test("stages wayland-client, wayland-cursor, and xkbcommon public headers", () => {
    for (const header of PUBLIC_HEADERS) {
      assert.ok(existsSync(join(sdk.includeDir, header)), `Missing SDK header ${header}`)
    }
    assert.ok(existsSync(sdk.waylandScanner), "Missing native wayland-scanner")
    assert.match(sdk.xkbcommonVersion, /^\d+\.\d+\.\d+/)
  })

  for (const target of [wasiTarget, WASI_THREADS_TARGET]) {
    test(`${target}: archives define the public client, cursor, and xkbcommon entry points`, () => {
      const libs = targetLibs(target)
      for (const { archive, symbols } of ARCHIVE_ENTRY_POINTS) {
        const defined = definedSymbols(libs[archive], target)
        for (const symbol of symbols) {
          assert.match(defined, new RegExp(`\\b${symbol}\\b`), `${archive} lacks ${symbol}`)
        }
      }
    })

    test(`${target}: pkg-config names every archive by directory and library`, () => {
      const libs = targetLibs(target)
      const output = execFileSync("pkg-config", ["--cflags", "--libs"].concat(PKG_CONFIG_MODULES), {
        encoding: "utf8",
        env: {
          ...process.env,
          PKG_CONFIG_LIBDIR: libs.pkgConfigDir,
          PKG_CONFIG_PATH: libs.pkgConfigDir,
        },
      })
      const flags = output.trim().split(/\s+/)
      assert.ok(flags.includes(`-I${sdk.includeDir}`), `pkg-config cflags: ${output}`)
      assert.ok(flags.includes(`-L${libs.libDir}`), `pkg-config libs: ${output}`)
      for (const archive of [
        libs.waylandClientLib,
        libs.waylandCursorLib,
        libs.xkbcommonLib,
        libs.ffiLib,
      ]) {
        // CMake's pkg_check_modules() only finds libraries given as -L and -l.
        assert.equal(dirname(archive), libs.libDir)
        const flag = `-l${basename(archive, ".a").replace(/^lib/, "")}`
        assert.ok(flags.includes(flag), `pkg-config libs omit ${flag}: ${output}`)
      }
    })
  }

  test("pkg-config finds the host scanner and the protocol files", () => {
    const { pkgConfigDir } = targetLibs(WASI_THREADS_TARGET)
    const variable = (module: string, name: string) =>
      execFileSync("pkg-config", [`--variable=${name}`, module], {
        encoding: "utf8",
        env: { ...process.env, PKG_CONFIG_LIBDIR: pkgConfigDir, PKG_CONFIG_PATH: pkgConfigDir },
      }).trim()
    assert.equal(variable("wayland-scanner", "wayland_scanner"), sdk.waylandScanner)
    const protocols = variable("wayland-protocols", "pkgdatadir")
    assert.ok(existsSync(join(protocols, "stable/xdg-shell/xdg-shell.xml")), protocols)
  })

  test("a stamped rebuild reuses every archive under the same exact-input key", async () => {
    const snapshot = (libs: WaylandSdkTargetLibs) => ({
      inputKey: libs.inputKey,
      mtimes: [libs.waylandClientLib, libs.waylandCursorLib, libs.xkbcommonLib, libs.ffiLib].map(
        (archive) => statSync(archive).mtimeMs,
      ),
    })
    const before = ALL_WASI_TARGETS.map((target) => snapshot(targetLibs(target)))
    sdk = await buildWaylandSdk(ALL_WASI_TARGETS)
    const after = ALL_WASI_TARGETS.map((target) => snapshot(targetLibs(target)))
    assert.deepEqual(after, before)
    assert.notEqual(before[0]?.inputKey, before[1]?.inputKey, "Targets must not share a key")
  })
})
