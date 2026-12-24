import { copyFileSync } from "node:fs"
import { resolve } from "node:path"

/** Waffle's answers for CPython's configure. */
const WAFFLE_CONFIG_SITE = "config.site-waffle"

/** From the host build directory, `cross-build/<target>` in the CPython checkout. */
const UPSTREAM_CONFIG_SITE = "../../Platforms/WASI/config.site-wasm32-wasi"

/**
 * `Platforms/WASI` sets CONFIG_SITE to its own file. configure takes a list and reads it in order, so
 * naming both files on its command line lets Waffle's correct CPython's. CPython ships its configure
 * arguments in sysconfig, so the path is relative and the same in every build.
 */
export const configSiteArgument = `CONFIG_SITE=${UPSTREAM_CONFIG_SITE} ../../../${WAFFLE_CONFIG_SITE}`

/** Puts Waffle's file where `configSiteArgument` finds it: beside the checkout, in `<work>/source`. */
export function installConfigSite(work: string): void {
  copyFileSync(resolve(import.meta.dirname, WAFFLE_CONFIG_SITE), resolve(work, WAFFLE_CONFIG_SITE))
}
