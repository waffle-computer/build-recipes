#!/usr/bin/env python3
"""Stands in for the Blender program in eevee_render_tests.py.

Rewrites host paths to guest paths, asks browser-daemon.ts to run Blender with them, and appends one
line to telemetry.jsonl per launch. The daemon copies the rendered frames back.
"""

import json
import os
import sys
import urllib.request
from pathlib import Path

OUTPUT = Path(os.environ["WAFFLE_SCENE_OUTPUT"])
TIMEOUT_MS = 480_000
# After a timeout the daemon also restarts the browser before it answers.
RESTART_SECONDS = 120
SCRIPT_FLAGS = ("-P", "--python")
OUTPUT_FLAGS = ("-o", "--render-output")


def post(path: str, body: dict) -> dict:
    port = json.loads((OUTPUT / "daemon.json").read_text())["port"]
    url = f"http://127.0.0.1:{port}{path}"
    timeout = TIMEOUT_MS / 1000 + RESTART_SECONDS
    with urllib.request.urlopen(url, json.dumps(body).encode(), timeout) as response:
        return json.load(response)


def translate(argv: list[str]) -> tuple[dict, list[Path]]:
    """Return the request for the daemon and the scenes it renders."""
    request = {"argv": [], "timeoutMs": TIMEOUT_MS, "scripts": {}, "outputDir": None}
    blends = []
    flag = None
    for argument in argv:
        path = Path(argument)
        if flag in SCRIPT_FLAGS:
            argument = f"/tmp/scripts/{path.name}"
            request["scripts"][argument] = str(path.resolve())
        elif flag in OUTPUT_FLAGS:
            argument = f"/tmp/out/{path.name}"
            request["outputDir"] = str(path.parent.resolve())
        elif path.suffix == ".blend" and path.is_file():
            blends.append(path.resolve())
            argument = f"/tmp/work/{blends[-1].parent.name}/{path.name}"
        request["argv"].append(argument)
        flag = argument
    return request, blends


def write_log(name: str, result: dict) -> None:
    logs = OUTPUT / "scene-logs"
    logs.mkdir(exist_ok=True)
    parts = [result["stdout"], result["stderr"], *result["pageErrors"], *result["consoleErrors"]]
    (logs / f"{name}-{os.getpid()}.log").write_text("\n".join(parts))


def main() -> int:
    request, blends = translate(sys.argv[1:])
    if blends:
        directory = blends[0].parent
        post("/sync", {"hostDir": str(directory), "guestDir": f"/tmp/work/{directory.name}"})
    result = post("/exec", request)
    write_log(blends[0].stem if blends else "gpu-info", result)
    counted = ("exitCode", "wallMs", "webgpuErrors", "bindFailed", "drawDeclined")
    launch = {
        "category": blends[0].parent.name if blends else None,
        "blends": [blend.name for blend in blends],
        **{name: result[name] for name in counted},
        "pageErrorCount": len(result["pageErrors"]),
        "consoleErrorCount": len(result["consoleErrors"]),
        "outputFiles": result["outputFiles"],
        "crashed": result["crashed"],
        "timedOut": result["timedOut"],
    }
    with open(OUTPUT / "telemetry.jsonl", "a") as telemetry:
        telemetry.write(json.dumps(launch) + "\n")
    print(result["stdout"], end="", flush=True)
    print(result["stderr"], end="", file=sys.stderr)
    return result["exitCode"]


if __name__ == "__main__":
    raise SystemExit(main())
