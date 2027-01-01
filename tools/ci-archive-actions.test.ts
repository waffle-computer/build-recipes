import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { YAML } from "bun";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

interface Step {
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface CompositeAction {
  readonly runs: { readonly steps: readonly Step[] };
}

/** Actions that download a pinned archive, with where each caches it below the workspace. */
const ARCHIVE_ACTIONS = [
  { action: "wasi-sdk", cached: "wasi-sdk/archives/wasi-sdk-35.0-x86_64-linux.tar.gz" },
  { action: "python-driver", cached: "python-driver/archives/python-driver.tar.gz" },
] as const;

const REPO_ROOT = resolve(import.meta.dirname, "..");
const WRONG_BYTES = "not the pinned archive";
const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function archiveStep(action: string): Required<Step> {
  const text = readFileSync(resolve(REPO_ROOT, `.github/actions/${action}/action.yml`), "utf8");
  const { steps } = (YAML.parse(text) as CompositeAction).runs;
  const step = steps.find(({ run }) => run !== undefined);
  if (!step?.run || !step.env) throw new Error(`${action} has no download step`);
  return { run: step.run, env: step.env };
}

function writeCommand(directory: string, name: string, body: string): void {
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Runs the action's shell with a `curl` that returns wrong bytes and a `tar` that records its call. */
function runWithWrongDownload(action: string, cached: string, cacheHit: boolean) {
  const root = mkdtempSync(join(tmpdir(), "archive-action-"));
  scratch.push(root);
  const commands = join(root, "commands");
  const temp = join(root, "temp");
  const archive = join(root, ".waffle-cache", cached);
  const downloaded = join(root, "downloaded");
  const extracted = join(root, "extracted");
  for (const directory of [commands, temp, dirname(archive)])
    mkdirSync(directory, { recursive: true });
  writeCommand(
    commands,
    "curl",
    `touch "${downloaded}"\nwhile [[ "$1" != -o ]]; do shift; done\nprintf '${WRONG_BYTES}' > "$2"`,
  );
  writeCommand(commands, "tar", `touch "${extracted}"`);
  if (cacheHit) writeFileSync(archive, "a damaged cache entry");

  const { run, env } = archiveStep(action);
  const result = spawnSync("bash", ["-e", "-c", run], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...env,
      PATH: `${commands}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      GITHUB_ENV: join(root, "github-env"),
      GITHUB_PATH: join(root, "github-path"),
    },
  });
  return {
    status: result.status,
    downloaded: existsSync(downloaded),
    extracted: existsSync(extracted),
    cached: existsSync(archive),
  };
}

describe("actions that unpack a pinned archive", () => {
  for (const { action, cached } of ARCHIVE_ACTIONS) {
    for (const cacheHit of [false, true]) {
      const start = cacheHit ? "after a corrupt cache hit" : "after a cache miss";
      test(`${action} refuses a download with the wrong bytes ${start}`, () => {
        const result = runWithWrongDownload(action, cached, cacheHit);
        expect(result).toEqual({ status: 1, downloaded: true, extracted: false, cached: false });
      });
    }
  }
});
