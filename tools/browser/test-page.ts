import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { waffle } from "@waffle-os/runtime/vite";
import { build } from "vite";
import { FamilyBrowserRoute } from "./family-browser-routes.ts";

/**
 * Builds the page's script `entry` into `outDir` with the runtime's Vite plugin, as an app does. So the
 * runtime's Workers and tools are in the site under their own names. Returns each file by its route.
 * The script is at `FamilyBrowserRoute.APP`.
 */
export async function buildTestPage(
  entry: string,
  outDir: string,
): Promise<ReadonlyMap<string, string>> {
  await build({
    root: dirname(entry),
    configFile: false,
    publicDir: false,
    logLevel: "error",
    plugins: [waffle()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      target: "esnext",
      rolldownOptions: {
        input: entry,
        output: { entryFileNames: FamilyBrowserRoute.APP.slice(1) },
      },
    },
  });
  const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name));
  return new Map(files.map((file) => [`/${relative(outDir, file)}`, file]));
}
