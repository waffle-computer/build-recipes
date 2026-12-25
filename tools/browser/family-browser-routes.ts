export const FamilyBrowserRoute = {
  PAGE: "/",
  APP: "/app.js",
  WAFFLIFY: "/wafflify.wasm",
  MANIFEST: "/manifest.json",
  PROGRAMS: "/programs/manifest.json",
} as const

/** The Workers of the runtime: where a page loads each from, and its source in the package. */
export const RUNTIME_WORKER_SOURCES = {
  "/worker.js": "kernel/worker/worker.ts",
  "/disk-worker.js": "kernel/page/disk-worker.ts",
  "/admission-worker.js": "kernel/worker/admission-worker.ts",
} as const
