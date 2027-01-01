import { describe, expect, test } from "bun:test";
import { assertKnownNetworkGap } from "./known-gap.ts";

const KNOWN = {
  status: 1,
  stdout: "",
  stderr: "Traceback (most recent call last):\nOSError: [Errno 40] Network unreachable\n",
};

describe("the known gap of the network cases", () => {
  test("accepts the known failure", () => {
    expect(() => assertKnownNetworkGap(KNOWN)).not.toThrow();
  });

  test("reports that the case passes again", () => {
    const answer = { status: 0, stdout: "unconnected: python datagram\n", stderr: "" };
    expect(() => assertKnownNetworkGap(answer)).toThrow(/passes now/);
  });

  test("rejects every other failure", () => {
    const others = [
      { ...KNOWN, status: -1 },
      { ...KNOWN, stdout: "unconnected: python datagram\n" },
      { ...KNOWN, stderr: "TimeoutError: timed out\n" },
    ];
    for (const answer of others) {
      expect(() => assertKnownNetworkGap(answer)).toThrow(/another way/);
    }
  });
});
