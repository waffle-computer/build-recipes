import { resolve } from "node:path"
import {
  readBlenderLock as readBlenderLockFromRoot,
  type BlenderLock,
  type LicensedComponent,
  type PinnedFile,
  type PythonPackage,
  type TestDataPin,
} from "../../../tools/notices/blender.ts"

export type { BlenderLock, LicensedComponent, PinnedFile, PythonPackage, TestDataPin }

export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
/**
 * Holds the source, the build tree, the installed program and the test data. Programs that run on
 * Waffle see it at its host path, so build rules and upstream's test commands need no rewriting.
 */
export const workRoot = resolve(packageRoot, ".build")

export function readBlenderLock(root: string = repoRoot): BlenderLock {
  return readBlenderLockFromRoot(root)
}
