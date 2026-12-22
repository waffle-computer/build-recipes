"""Stands in for oiiotool in run-scenes.test.ts. Each byte of a file is a pixel of a one-row image."""

import os
import subprocess
import sys
from itertools import zip_longest
from pathlib import Path


def main():
    image, frame = (Path(path).read_bytes() for path in sys.argv[1:3])
    pixels = [left != right for left, right in zip_longest(image, frame)]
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
