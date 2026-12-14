import { resolve } from "node:path"
import { wasiTarget } from "@waffle-os/runtime/tooling"
import { generateRustNotices } from "../../../tools/program-notices.ts"

const root = resolve(import.meta.dirname, "..")
generateRustNotices({
  root,
  packages: ["waffle-findutils-source"],
  targets: [wasiTarget],
})
