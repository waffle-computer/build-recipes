import { pathToFileURL } from "node:url";
import { wasiCommandPath } from "@waffle-os/runtime/tooling";

interface WasiCommandModule {
  readonly memoryForProgram: (bytes: Uint8Array) => WebAssembly.Memory | undefined;
}

const loaded = (await import(pathToFileURL(wasiCommandPath()).href)) as WasiCommandModule;

/**
 * The memory that a test has to give a packed program as `env.memory` when it makes the instance
 * itself. Undefined for a program that brings its own, and for one whose threads share theirs.
 */
export const { memoryForProgram } = loaded;
