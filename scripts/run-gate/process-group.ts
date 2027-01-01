import { setTimeout as sleep } from "node:timers/promises";

/** How long a group that was asked to stop has to clean up after itself before it is killed. */
const STOP_GRACE_MS = 5_000;
const POLL_MS = 50;
/** Delivers nothing, and reports whether the group has any process. */
const PROBE = 0;

/** Signals every process in the group `leader` leads, and returns whether there is any. */
function signalGroup(leader: number, signal: NodeJS.Signals | typeof PROBE): boolean {
  try {
    process.kill(-leader, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Asks a process group to stop, and kills what is left of it after a grace period. A process in
 * another group gets no signal from here. Build tools such as Ninja start their commands that way
 * and stop them when they are asked to stop themselves.
 */
export async function stopGroup(leader: number, signal: NodeJS.Signals): Promise<void> {
  const deadline = Date.now() + STOP_GRACE_MS;
  signalGroup(leader, signal);
  while (signalGroup(leader, PROBE)) {
    if (Date.now() >= deadline) {
      signalGroup(leader, "SIGKILL");
      return;
    }
    await sleep(POLL_MS);
  }
}
