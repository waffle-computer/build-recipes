import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, resolve } from "node:path";

const HOST = "127.0.0.1";

/**
 * Serves a build's files of copies and notes which ones a runtime asks for, because that is what a page would download.
 *
 * Bun's stack traces don't name the functions of a program. There a runtime can't tell which copies a fork needs, and asks
 * for all of them. So a test of `usual-forks.json` has to run in Node.
 */
export interface CopiesServer {
  /** For `loadStagedProgramPackage`. */
  readonly address: (path: string) => string;
  /** Their names, each once, in the order of the first request. */
  readonly requested: () => string[];
  readonly stop: () => Promise<void>;
}

export async function serveCopies(distDir: string): Promise<CopiesServer> {
  const names = new Set<string>();
  const server = createServer(({ url = "/" }, response) => {
    const name = basename(new URL(url, `http://${HOST}`).pathname);
    names.add(name);
    readFile(resolve(distDir, name)).then(
      // Without this type a runtime refuses the file, and makes all copies itself.
      (bytes) => response.writeHead(200, { "content-type": "application/wasm" }).end(bytes),
      (error: unknown) => response.writeHead(404).end(String(error)),
    );
  });
  server.listen(0, HOST);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    address: (path) => `http://${HOST}:${port}/${basename(path)}`,
    requested: () => Array.from(names),
    stop: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
