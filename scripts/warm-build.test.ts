import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling";
import { repoRoot } from "../packages/wink/scripts/common.ts";

setDefaultTimeout(60_000);

const WINK = "packages/wink/scripts/build-wink.ts";
const TINT = "packages/wink/scripts/build-tint.ts";
const SDL = "packages/sdl3-wink/scripts/build-sdl3.ts";
const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
let root: string;

function file(path: string, contents: string): void {
  const dest = join(root, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, contents, { mode: 0o755 });
}

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

/** Run the real drivers and stamp checks with tiny inputs and stand-ins for the native tools. */
function stageDrivers(): void {
  for (const path of [
    WINK,
    TINT,
    SDL,
    "packages/wink/scripts/common.ts",
    "packages/sdl3-wink/scripts/common.ts",
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(repoRoot, path), join(root, path));
  }
  for (const path of [
    "node_modules",
    "packages/wink/LICENSE",
    "packages/wink/src",
    "packages/wink/include",
    "packages/wink/patches",
    "packages/sdl3-wink/LICENSE",
    "packages/sdl3-wink/licenses",
    "packages/sdl3-wink/src",
    "packages/sdl3-wink/patches",
    "packages/sdl3-wink/sources.lock.json",
    "packages/webgpu-sdk/include",
    "tools/offline",
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(join(repoRoot, path), join(root, path));
  }
  file(
    "packages/webgpu-sdk/scripts/offline-sysroot.ts",
    `
    export function ensureWasiSysrootConfig({ target }) {
      const cfg = { target, sdk: process.cwd(), sysroot: process.cwd(), linker: "clang", cFlags: [] }
      return { cfg, env: process.env }
    }
    export const resolveOfflineSysrootEnv = () => {}
    export const resolvePinnedWasiEnv = () => {}
  `,
  );
  file(
    "packages/webgpu-sdk/scripts/build-sdk.ts",
    `
    export const stageWebGpuSdkHeaders = () => ({ inputFiles: [] })
  `,
  );
  file(
    "packages/webgpu-sdk/scripts/build-wayland-sdk.ts",
    `
    export const buildWaylandSdk = ([target]) => ({ targets: { [target]: { inputKey: "wayland" } } })
    export const verifyOfflineWaylandSdkPreflight = () => {}
  `,
  );
  file(
    "tools/notices/installed-notices.ts",
    `
    export * from "${repoRoot}/tools/notices/installed-notices.ts"
    export const builtLibraryNotices = () => [{ heading: "test", body: "test" }]
  `,
  );
  file("tools/notices/ninja-sources.ts", "export const ninjaBuildSources = () => ({})");
}

function stageTools(): void {
  for (const bin of [
    "bin/ninja",
    "bin/patch",
    "bin/llvm-nm",
    "meson-venv/bin/meson",
    "meson-venv/bin/python",
  ]) {
    file(bin, "#!/bin/sh\nexit 0\n");
  }
  file("bin/clang", '#!/bin/sh\necho "$@" >> commands\n');
  file(
    "bin/cmake",
    `#!/bin/sh
set -eu
echo "$@" >> commands
case "$1" in
  --build)
    mkdir -p "$2/src/tint"
    touch "$2/src/tint/libtint_api.a" ;;
  --install)
    mkdir -p "$SDL_PREFIX/lib" "$SDL_PREFIX/include/SDL3"
    touch "$SDL_PREFIX/lib/libSDL3.a" "$SDL_PREFIX/include/SDL3/SDL.h" ;;
esac
`,
  );
  file(
    "bin/llvm-ar",
    `#!/bin/sh
set -e
[ "$1" = -M ] || exit 0
read -r command archive
if [ -z "$MESA_GIT_SHA1_OVERRIDE" ]; then
  echo tint > "$archive"
  exit 0
fi
echo "(git-$(echo "$MESA_GIT_SHA1_OVERRIDE" | cut -c1-10))" > "$archive"
if [ "$INTERRUPT" = yes ]; then
  echo "interrupted after replacing Mesa" >&2
  exit 1
fi
`,
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "warm-build-"));
  stageDrivers();
  stageTools();
  file(
    "build.ts",
    `
    import { mkdirSync, writeFileSync } from "node:fs"
    import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
    import { ensureMesaSourceCache } from "./${WINK}"
    import { ensureDawnSourceCache } from "./${TINT}"
    import { buildSdl3, ensureSdlSourceCache } from "./${SDL}"
    function header(path) {
      mkdirSync(path, { recursive: true })
      writeFileSync(path + "/wink.h", "fixture")
    }
    ensureMesaSourceCache({ populate: dir => header(dir + "/src/gallium/targets/wink-wasm") })
    ensureDawnSourceCache({ populate: dir => {
      header(dir + "/src/tint")
      header(dir + "/src/utils")
    } })
    ensureSdlSourceCache({ populate: dir => mkdirSync(dir + "/src/video/wayland", { recursive: true }) })
    await buildSdl3([WASI_THREADS_TARGET])
  `,
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function build(revision = FIRST, interrupt = false): string {
  const lock = "packages/wink/sources.lock.json";
  const pins = JSON.parse(readFileSync(join(repoRoot, lock), "utf8")) as {
    upstreams: { mesaWink: { revision: string } };
  };
  pins.upstreams.mesaWink.revision = revision;
  file(lock, JSON.stringify(pins));
  file("commands", "");
  execFileSync(process.execPath, ["build.ts"], {
    cwd: root,
    env: {
      PATH: `${root}/bin:${process.env.PATH}`,
      WAFFLE_WINK_SOURCE_CACHE: root,
      WAFFLE_SDL3_SOURCE_CACHE: root,
      SDL_PREFIX: join(root, "packages/sdl3-wink/.build/sdl3", WASI_THREADS_TARGET),
      INTERRUPT: interrupt ? "yes" : "no",
    },
    stdio: "pipe",
  });
  return read("commands");
}

test("restoring a Mesa pin after an interrupted replacement rebuilds its archive", () => {
  const archive = join("packages/wink/.build/wink", WASI_THREADS_TARGET, "libwink.a");
  build();
  const original = read(archive);
  expect(original).toContain(FIRST.slice(0, 10));
  expect(() => build(SECOND, true)).toThrow("interrupted after replacing Mesa");
  expect(read(archive)).toContain(SECOND.slice(0, 10));
  build();
  expect(read(archive)).toBe(original);
  expect(build()).toBe("");
});

test.each([
  [WINK, "-O2", "-O3"],
  [TINT, "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_BUILD_TYPE=Debug"],
  [SDL, "-DSDL_AUDIO=OFF", "-DSDL_AUDIO=ON"],
] as const)("a change to %s alone invalidates the warm build", (driver, before, after) => {
  expect(build()).toContain(before);
  expect(build()).toBe("");
  expect(read(driver)).toContain(before);
  file(driver, read(driver).replace(before, after));
  expect(build()).toContain(after);
  expect(build()).toBe("");
});
