import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const wrapper = resolve(import.meta.dirname, "with-build-cache.sh");

test.skipIf(process.platform === "win32")(
  "a mounted but unwritable cache falls back without overriding an explicit directory",
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-build-cache-"));
    try {
      const tool = (toolName: string, body: string) =>
        writeFileSync(join(scratch, toolName), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      tool("mountpoint", "exit 0");
      tool("mkdir", "exit 1");
      tool("sccache", 'test "$1" = --stop-server && echo "$SCCACHE_SERVER_UDS"');
      const explicit = join(scratch, "custom cache");
      const cases = [
        [undefined, "unset"],
        ["", "unset"],
        [explicit, explicit],
      ] as const;
      for (const [value, expected] of cases) {
        const result = spawnSync(
          "bash",
          [
            wrapper,
            "bash",
            "-c",
            'echo "${SCCACHE_DIR-unset}"; echo "$SCCACHE_SERVER_UDS"; exit 47',
          ],
          {
            encoding: "utf8",
            env: {
              PATH: `${scratch}:/usr/bin:/bin`,
              SCCACHE_SOCKET_ROOT: scratch,
              SCCACHE_DIR: value,
            },
          },
        );
        expect(result.status, result.stderr).toBe(47);
        const [selected, server, stopped] = result.stdout.trim().split("\n");
        expect(selected).toBe(expected);
        expect(server?.startsWith(join(scratch, "sc."))).toBe(true);
        expect(stopped).toBe(server);
        expect(readdirSync(scratch).some((entry) => entry.startsWith("sc."))).toBe(false);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
