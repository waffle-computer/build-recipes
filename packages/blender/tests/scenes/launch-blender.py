#!/usr/bin/env python3
"""Stands in for the Blender program in eevee_render_tests.py.

Hands the arguments to browser-daemon.ts, which runs Blender with them and writes the frames.
"""

import json
import os
import sys
import urllib.request


def main() -> int:
    url = f"http://127.0.0.1:{os.environ['WAFFLE_SCENE_PORT']}/launch"
    with urllib.request.urlopen(url, json.dumps(sys.argv[1:]).encode()) as response:
        result = json.load(response)
    print(result["stdout"], end="", flush=True)
    print(result["stderr"], end="", file=sys.stderr)
    return result["exitCode"]


if __name__ == "__main__":
    raise SystemExit(main())
