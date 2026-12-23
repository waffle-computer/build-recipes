import { resolve } from "node:path"

/** Waffle's answers for CPython's configure. */
export const waffleConfigSite = resolve(import.meta.dirname, "config.site-waffle")

/** From the host build directory, `cross-build/<target>` in the CPython checkout. */
const UPSTREAM_CONFIG_SITE = "../../Platforms/WASI/config.site-wasm32-wasi"

/**
 * `Platforms/WASI` sets CONFIG_SITE to its own file. configure takes a list and reads it in order, so
 * naming both files on its command line lets Waffle's correct CPython's.
 */
export const configSiteArgument = `CONFIG_SITE=${UPSTREAM_CONFIG_SITE} ${waffleConfigSite}`
