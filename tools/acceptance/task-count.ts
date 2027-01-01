import type { CommandResult, Runtime, SpawnCommandOptions } from "@waffle-os/runtime";
import { assert, required } from "./session.ts";

export interface CountedRun {
  readonly result: CommandResult;
  /** The threads and child processes that the command and its children started. */
  readonly tasks: number;
}

/**
 * Runs a command, counts what it started and checks that all of it has ended. The kernel numbers threads and processes
 * in one order and never gives a number twice, so a second command, `after`, shows how many the first one used. Nothing
 * else may start a program at the same time.
 */
export async function runCountingTasks(
  runtime: Runtime,
  [command, ...args]: readonly [string, ...string[]],
  options: SpawnCommandOptions,
  [after, ...afterArgs]: readonly [string, ...string[]],
): Promise<CountedRun> {
  const running = runtime.spawn(command, args, options);
  const result = await running.result;
  const first = required(await running.pid, `pid of ${command}`);
  const next = runtime.spawn(after, afterArgs);
  await next.result;
  const last = required(await next.pid, `pid of ${after}`);
  const ids = Array.from({ length: last - first - 1 }, (_, index) => first + 1 + index);
  const entries = await Promise.all(ids.map((id) => runtime.filesystem.lookup(`/proc/${id}`)));
  const left = ids.filter((_, index) => entries[index] !== undefined);
  assert(left.length === 0, `${command} left ${left.join(", ")} behind`);
  return { result, tasks: ids.length };
}
