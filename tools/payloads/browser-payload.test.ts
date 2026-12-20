import assert from "node:assert/strict"
import { gunzipSync } from "node:zlib"
import { describe, expect, test } from "bun:test"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import { describePayloadArchive } from "./archive.ts"
import {
  hydrateMountedPayloads,
  joinMountPath,
  parseDeterministicPayloadTar,
  type PayloadMountFilesystem,
} from "./browser-payload.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function makeMemoryFs(): {
  readonly fs: PayloadMountFilesystem
  readonly dirs: string[]
  readonly files: Map<string, Uint8Array>
} {
  const dirs: string[] = []
  const files = new Map<string, Uint8Array>()
  return {
    dirs,
    files,
    fs: {
      mkdirp: async (path: string) => {
        dirs.push(path)
      },
      writeFile: async (path: string, data: Uint8Array) => {
        files.set(path, data)
      },
    },
  }
}

describe("generic browser payload tar parser and mount hydrator", () => {
  test("parses deterministic archives including PAX long paths and matches describePayloadArchive", () => {
    const longMember = `scripts/startup/bl_ui/${"nested_panel_".repeat(8)}properties_scene.py`
    expect(longMember.length).toBeGreaterThan(100)
    const archive = createDeterministicTarGz([
      {
        path: "datafiles/colormanagement/config.ocio",
        bytes: encoder.encode("ocio: 2\n"),
        mode: 0o644,
      },
      { path: longMember, bytes: encoder.encode("# blender ui\n"), mode: 0o644 },
    ])
    const described = describePayloadArchive(archive, "blender-resources.tgz")
    const tarBytes = new Uint8Array(gunzipSync(archive))
    const parsed = parseDeterministicPayloadTar(
      tarBytes,
      described.descriptor,
      "blender-resources.tgz",
    )

    expect(Array.from(parsed.keys())).toEqual(["datafiles/colormanagement/config.ocio", longMember])
    expect(decoder.decode(parsed.get("datafiles/colormanagement/config.ocio"))).toBe("ocio: 2\n")
    expect(decoder.decode(parsed.get(longMember))).toBe("# blender ui\n")
  })

  test("rejects descriptor drift, symlinks, bad checksums, non-zero padding, and file/dir collisions", () => {
    const archive = createDeterministicTarGz([
      { path: "datafiles/startup.txt", bytes: encoder.encode("hello\n"), mode: 0o644 },
    ])
    const described = describePayloadArchive(archive, "sample.tgz")
    const tarBytes = new Uint8Array(gunzipSync(archive))

    expect(() =>
      parseDeterministicPayloadTar(
        tarBytes,
        { ...described.descriptor, tarBytes: described.descriptor.tarBytes + 512 },
        "sample.tgz",
      ),
    ).toThrow(/tar byte length/)

    expect(() =>
      parseDeterministicPayloadTar(
        tarBytes,
        { ...described.descriptor, payloadCount: 2 },
        "sample.tgz",
      ),
    ).toThrow(/tar totals/)

    expect(() =>
      parseDeterministicPayloadTar(
        tarBytes,
        { ...described.descriptor, payloadBytes: described.descriptor.payloadBytes + 1 },
        "sample.tgz",
      ),
    ).toThrow(/tar totals/)

    const badChecksum = new Uint8Array(tarBytes)
    badChecksum[0] = badChecksum[0]! ^ 0x01
    expect(() =>
      parseDeterministicPayloadTar(badChecksum, described.descriptor, "sample.tgz"),
    ).toThrow(/checksum/)

    const badPadding = new Uint8Array(tarBytes)
    badPadding[512 + 10] = 0x7f
    expect(() =>
      parseDeterministicPayloadTar(badPadding, described.descriptor, "sample.tgz"),
    ).toThrow(/non-zero tar entry padding/)

    const symlinkArchive = createDeterministicTarGz([
      { path: "a/link", bytes: new Uint8Array(0), mode: 0o777, linkname: "target" },
      { path: "a/target", bytes: encoder.encode("x"), mode: 0o644 },
    ])
    expect(() => describePayloadArchive(symlinkArchive, "symlink.tgz")).toThrow(
      /unsupported non-regular tar entry type '2'|must not contain symlinks/,
    )
    const symlinkTar = new Uint8Array(gunzipSync(symlinkArchive))
    expect(() =>
      parseDeterministicPayloadTar(
        symlinkTar,
        { tarBytes: symlinkTar.byteLength, payloadCount: 2, payloadBytes: 1 },
        "symlink.tgz",
      ),
    ).toThrow(/unexpected tar link|expected regular tar file/)

    const collidingArchive = createDeterministicTarGz([
      { path: "datafiles", bytes: encoder.encode("file"), mode: 0o644 },
      { path: "datafiles/a.txt", bytes: encoder.encode("nested"), mode: 0o644 },
    ])
    expect(() => describePayloadArchive(collidingArchive, "collide.tgz")).toThrow(
      /collides with directory prefix/,
    )
    const collidingTar = new Uint8Array(gunzipSync(collidingArchive))
    expect(() =>
      parseDeterministicPayloadTar(
        collidingTar,
        { tarBytes: collidingTar.byteLength, payloadCount: 2, payloadBytes: 10 },
        "collide.tgz",
      ),
    ).toThrow(/path collision/)
  })

  test("joins root and subtree mountPaths and rejects unsafe mount or member paths", () => {
    expect(joinMountPath("/", "Lib/os.py")).toBe("/Lib/os.py")
    expect(joinMountPath("/usr/share/blender/5.2", "datafiles/colormanagement/config.ocio")).toBe(
      "/usr/share/blender/5.2/datafiles/colormanagement/config.ocio",
    )
    for (const badMount of ["", "usr/share", "/usr/share/", "/usr/../etc", "/usr//share"]) {
      expect(() => joinMountPath(badMount, "a.txt")).toThrow(/mountPath|unsafe/)
    }
    for (const badMember of ["", "/abs", "a/../b", "a//b", "a\\b"]) {
      expect(() => joinMountPath("/usr/share/blender/5.2", badMember)).toThrow(/unsafe/)
    }
  })

  test("hydrates non-root and root payloads together and fails closed on cross-payload collisions", async () => {
    const { fs, dirs, files } = makeMemoryFs()
    const written = await hydrateMountedPayloads(fs, [
      {
        label: "blender/resources",
        mountPath: "/usr/share/blender/5.2",
        files: new Map([
          ["datafiles/colormanagement/config.ocio", encoder.encode("ocio")],
          ["scripts/startup/init.py", encoder.encode("pass\n")],
        ]),
      },
      {
        label: "python/stdlib",
        mountPath: "/",
        files: new Map([["Lib/os.py", encoder.encode("# os\n")]]),
      },
    ])

    expect(written.toSorted()).toEqual([
      "/Lib/os.py",
      "/usr/share/blender/5.2/datafiles/colormanagement/config.ocio",
      "/usr/share/blender/5.2/scripts/startup/init.py",
    ])
    expect(dirs).toEqual([
      "/Lib",
      "/usr/share/blender/5.2/datafiles/colormanagement",
      "/usr/share/blender/5.2/scripts/startup",
    ])
    expect(decoder.decode(files.get("/Lib/os.py"))).toBe("# os\n")
    expect(
      decoder.decode(files.get("/usr/share/blender/5.2/datafiles/colormanagement/config.ocio")),
    ).toBe("ocio")

    const colliding = makeMemoryFs()
    await assert.rejects(
      hydrateMountedPayloads(colliding.fs, [
        {
          label: "a/res",
          mountPath: "/usr/share/app",
          files: new Map([["file.txt", encoder.encode("one")]]),
        },
        {
          label: "b/res",
          mountPath: "/",
          files: new Map([["usr/share/app/file.txt", encoder.encode("two")]]),
        },
      ]),
      /mounted path collision at "\/usr\/share\/app\/file\.txt"/,
    )
    expect(colliding.files.size).toBe(0)

    const prefixColliding = makeMemoryFs()
    await assert.rejects(
      hydrateMountedPayloads(prefixColliding.fs, [
        {
          label: "a/res",
          mountPath: "/usr/share",
          files: new Map([["app", encoder.encode("file")]]),
        },
        {
          label: "b/res",
          mountPath: "/usr/share/app",
          files: new Map([["nested.txt", encoder.encode("child")]]),
        },
      ]),
      /path collision between file "\/usr\/share\/app"/,
    )
    expect(prefixColliding.files.size).toBe(0)
  })
})
