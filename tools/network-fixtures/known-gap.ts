/** What a Python network case did. */
export interface NetworkCaseAnswer {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const FAILED = 1;
const UNREACHABLE = "OSError: [Errno 40] Network unreachable\n";

/**
 * The one network case that fails, because the runtime has no datagrams to other computers yet. Once
 * it passes, delete this file: the case is then checked like the others, and it opens an association.
 */
export const KNOWN_NETWORK_GAP = {
  mode: "udp-echo",
  reason: "The runtime can't send datagrams to other computers yet",
} as const;

/** The case fails only in the known way. Any other answer is an error, also the right one. */
export function assertKnownNetworkGap({ status, stdout, stderr }: NetworkCaseAnswer): void {
  const { mode, reason } = KNOWN_NETWORK_GAP;
  if (status === 0) {
    throw new Error(`Network case ${mode} passes now. Delete its known gap: "${reason}"`);
  }
  if (status === FAILED && stdout === "" && stderr.endsWith(UNREACHABLE)) return;
  const answer = JSON.stringify({ status, stdout, stderr });
  throw new Error(`Network case ${mode} fails in another way than its known gap: ${answer}`);
}
