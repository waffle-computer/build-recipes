"""Stands in for oiiotool in run-scenes.test.ts. Each byte of a file is a pixel of a one-row image.

A file that begins with RGB has three channels, and one that begins with BAD cannot be read.
"""

import os
import subprocess
import sys
from itertools import zip_longest
from pathlib import Path


def read(path):
    pixels = Path(path).read_bytes()
    if pixels.startswith(b"BAD"):
        sys.exit(f"oiiotool ERROR: read : {path}")
    return pixels


def main():
    if sys.argv[1] == "--version":
        print("3.1.12.1")
        return 0
    if sys.argv[2] == "--echo":
        pixels = read(sys.argv[1])
        channels = 3 if pixels.startswith(b"RGB") else 4
        shape = {"{TOP.geom}": f"{len(pixels)}x1+0+0", "{TOP.nchannels}": str(channels)}
        text = sys.argv[3]
        for name, value in shape.items():
            text = text.replace(name, value)
        print(text)
        return 0
    image, frame = map(read, sys.argv[1:3])
    # Like oiiotool, count what one image lacks as black.
    pixels = [left != right for left, right in zip_longest(image, frame, fillvalue=0)]
    if "--diff" not in sys.argv:
        lost = int(os.environ.get("LOSE_PIXELS", "0"))
        values = bytes(255 * differs for differs in pixels).replace(b"\xff", b"\0", lost)
        Path(sys.argv[-1]).write_bytes(b"P5\n%d 1\n255\n" % len(pixels) + values)
        return 0
    subprocess.run(["sh", "-c", os.environ.get("SPOIL", ""), *sys.argv[:3]], check=False)
    failing = sum(pixels)
    if failing:
        print("  Max error  = 0.5 @ (0, 0, R)")
        print(f"  {len(pixels)} pixels (100%) over 1e-06")
        print(f"  {failing} pixels (50%) over {sys.argv[4]}")
    return int(failing > int(os.environ.get("ALLOWED_PIXELS", "0")))


if __name__ == "__main__":
    sys.exit(main())
