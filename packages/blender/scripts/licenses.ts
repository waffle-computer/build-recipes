import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { BLENDER_STATIC_LIBRARIES } from "../../../tools/blender-inputs.ts"
import {
  evaluateSpdxExpression,
  LICENSE_POLICY,
  type SpdxEvaluation,
} from "../../../tools/program-spdx.ts"
import { readStaticLibraryLock, staticLibraryClosure } from "../../../tools/static-libraries.ts"
import { packageRoot, readBlenderLock, repoRoot } from "./lock.ts"

export interface LicensedComponent {
  readonly name: string
  readonly spdx: string
}

interface GpuStackLock {
  readonly upstreams: Readonly<Record<string, { readonly license: string }>>
}

interface BlenderLicenseFields {
  readonly upstream: { readonly blender: { readonly spdx: string } }
  readonly wasiLibc: { readonly spdx: string }
}

/** CPython with its bundled HACL* (MIT) and expat (MIT); packages/python records the texts. */
const CPYTHON: LicensedComponent = { name: "cpython", spdx: "PSF-2.0 AND MIT" }
/** wayland-client, wayland-cursor, libffi and libxkbcommon, from the WebGPU SDK. */
const WAYLAND: LicensedComponent = { name: "wayland", spdx: "MIT" }
const GPU_STACK_LOCKS = [
  "packages/wink/sources.lock.json",
  "packages/epoxy-wink/sources.lock.json",
] as const

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}

/** Everything linked into or shipped with Blender, with the license its own lock declares. */
export function blenderComponents(): readonly LicensedComponent[] {
  const own = readJson<BlenderLicenseFields>(resolve(packageRoot, "sources.lock.json"))
  const libraries = readStaticLibraryLock(repoRoot)
  const gpu = GPU_STACK_LOCKS.flatMap((path) =>
    Object.entries(readJson<GpuStackLock>(resolve(repoRoot, path)).upstreams),
  )
  return [
    { name: "blender", spdx: own.upstream.blender.spdx },
    { name: "wasi-libc", spdx: own.wasiLibc.spdx },
    CPYTHON,
    WAYLAND,
  ].concat(
    readBlenderLock().pythonPackages.map(({ name, spdx }) => ({ name, spdx })),
    gpu.map(([name, pin]) => ({ name, spdx: pin.license })),
    staticLibraryClosure(libraries, BLENDER_STATIC_LIBRARIES).map((name) => ({
      name,
      spdx: libraries[name].spdx,
    })),
  )
}

/** The combined license of the linked program, under the family's copyleft opt-in. */
export function blenderLicenseClosure(): SpdxEvaluation {
  const expression = blenderComponents()
    .map((component) => `(${component.spdx})`)
    .join(" AND ")
  return evaluateSpdxExpression(expression, LICENSE_POLICY.COPYLEFT_OPT_IN, "blender")
}
