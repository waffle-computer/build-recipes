#!/usr/bin/env python3
"""Render one category of Blender's EEVEE tests on Waffle and compare it with desktop Blender.

Blender's own `eevee_render_tests.py` picks the scenes and compares them with its reference images.
This script starts the browser, compares the same frames with the images desktop Blender rendered on
this GPU, and writes `complete.json` last. README.md has the usage and the rules.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
LAUNCHER = HERE / "launch-blender.py"
DAEMON = HERE / "browser-daemon.ts"
SCENES_PER_LAUNCH = 5
DAEMON_START_SECONDS = 180

RESULT = r"^\[\s+{}\s+\]\s+(\S+)\s*$"
FAILED = RESULT.format("FAILED")
OUTCOMES = {
    "passed": RESULT.format("OK"),
    "failed": FAILED,
    "verifyFailed": r"Render result is different from reference image\n" + FAILED[1:],
    "crashed": r"Crash running Blender\n" + FAILED[1:],
    "noOutput": r"No render result file found\n" + FAILED[1:],
}
# Blender reports a missing render by this temporary path, and by scene name everywhere else.
TEMPORARY_FRAME = re.compile(r"^(?:.*/)?tmp_(.+)0001\.png$")

# Percent of pixels that may differ, and by how much of 255. These are the limits
# eevee_render_tests.py sets for OpenGL when the vendor is not NVIDIA.
DEFAULT_LIMITS = (0.08, 4)
LIMITS = {
    "camera": (0.14, 6),
    "displacement": (0.1, 7),
    "grease_pencil": (0.1, 6),
    "image_colorspace": (0.15, 4),
    "image_mipmap": (0.08, 8),
    "integrator": (0.08, 8),
    "light_linking": (0.08, 8),
    "pointcloud": (0.08, 8),
    "principled_bsdf": (0.09, 4),
    "render_layer": (0.5, 8),
    "shader": (0.2, 4),
    "texture": (0.46, 6),
    "transparency": (0.22, 10),
}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def refuse_output(output: Path, native: Path) -> None:
    if output.exists() and any(output.iterdir()):
        sys.exit(f"{output} is not empty. Use a new directory for each run.")
    parents = [path for path in output.resolve().parents if path.exists()]
    if native.exists() and any(path.samefile(native) for path in parents):
        sys.exit(f"{output} is inside the native images in {native}")


def verify_native_images(directory: Path, listed: dict[str, str]) -> None:
    """Stop unless the directory holds exactly the listed images."""
    found = {image.stem: sha256(image) for image in directory.glob("*.png")}
    problems = [f"missing {name}" for name in sorted(listed.keys() - found.keys())]
    problems += [f"unexpected {name}" for name in sorted(found.keys() - listed.keys())]
    both = sorted(listed.keys() & found.keys())
    problems += [f"changed {name}" for name in both if found[name] != listed[name]]
    if problems:
        sys.exit(f"Wrong native images in {directory}: {', '.join(problems)}")


def wait_for_daemon(daemon: subprocess.Popen, output: Path) -> dict:
    state = output / "daemon.json"
    deadline = time.monotonic() + DAEMON_START_SECONDS
    while not state.is_file():
        if daemon.poll() is not None or time.monotonic() > deadline:
            sys.exit(f"The browser did not start:\n{(output / 'daemon.log').read_text()}")
        time.sleep(0.2)
    return json.loads(state.read_text())


def find_scenes(tests: Path, scenes: Path) -> list[str]:
    sys.path.insert(0, str(tests))
    import eevee_render_tests
    from modules import render_report

    blocklist = eevee_render_tests.BLOCKLIST + eevee_render_tests.BLOCKLIST_OPENGL
    return sorted(Path(blend).stem for blend in render_report.blend_list(scenes, blocklist, ""))


def read_report(report: str) -> dict:
    results = {}
    for outcome, pattern in OUTCOMES.items():
        reported = re.findall(pattern, report, re.MULTILINE)
        tests = sorted({TEMPORARY_FRAME.sub(r"\1", name) for name in reported})
        results |= {outcome: len(tests), f"{outcome}Tests": tests}
    return results


def render(source: Path, category: str, output: Path, oiiotool: str) -> tuple[int, dict]:
    """Run Blender's test script a few scenes at a time. Return its exit code and results."""
    tests = source / "tests/python"
    scenes = source / "tests/files/render" / category
    command = [sys.executable, str(tests / "eevee_render_tests.py"), "--batch"]
    command += ["--blender", str(LAUNCHER), "--testdir", str(scenes), "--outdir", str(output)]
    command += ["--oiiotool", oiiotool, "--gpu-backend", "opengl"]
    names = find_scenes(tests, str(scenes))
    exit_code, reports = 0, []
    for start in range(0, len(names), SCENES_PER_LAUNCH):
        # The filter takes patterns, and excludes what follows a hyphen.
        selected = ":".join(names[start : start + SCENES_PER_LAUNCH]).replace("-", "?")
        env = os.environ | {"BLENDER_TEST_FILTER": selected}
        run = subprocess.run(command, env=env, stdout=subprocess.PIPE, text=True, check=False)
        exit_code = run.returncode or exit_code
        reports.append(run.stdout)
    report = "\n".join(reports)
    (output / "report.log").write_text(report)
    results = read_report(report)
    skipped = set(names).difference(results["passedTests"], results["failedTests"])
    if skipped or not names:
        sys.exit(
            f"Blender's script reported no result for {', '.join(sorted(skipped)) or category}"
        )
    return exit_code, results


def compare_with_native(
    category: str, frames: Path, native: Path, listed: dict[str, str], oiiotool: str
) -> dict:
    percent, difference = LIMITS.get(category, DEFAULT_LIMITS)
    limits = ["--fail", str(difference / 255), "--failpercent", str(percent), "--diff"]
    rendered = sorted(frames.glob("*.png"))
    comparable = [frame for frame in rendered if frame.stem in listed]
    failed = []
    for frame in comparable:
        verify_native_images(native, listed)
        command = [oiiotool, str(native / frame.name), str(frame), *limits]
        output = {"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT, "text": True}
        run = subprocess.run(command, **output, check=False)
        if run.returncode == 0:
            continue
        largest = re.search(r"Max error\s*=\s*(\S+)", run.stdout)
        over = re.findall(r"\S+ pixels .* over \S+", run.stdout)
        failed.append(
            {
                "test": frame.stem,
                "maxError": float(largest.group(1)) if largest else None,
                "overThreshold": over[-1] if over else None,
            }
        )
    return {
        "compared": len(comparable),
        "passed": len(comparable) - len(failed),
        "failed": len(failed),
        "missingNative": len(rendered) - len(comparable),
        "failedTests": failed,
    }


def add_up_telemetry(telemetry: Path) -> dict:
    launches = [json.loads(line) for line in telemetry.read_text().splitlines()]
    counters = {name: name for name in ("webgpuErrors", "bindFailed", "drawDeclined")}
    counters |= {"pageErrors": "pageErrorCount", "timedOut": "timedOut", "crashed": "crashed"}
    totals = {total: sum(launch[name] for launch in launches) for total, name in counters.items()}
    return {"invocations": len(launches)} | totals


def write_record(output: Path, record: dict) -> None:
    """Hash every result file and put the record in place in one step."""
    results = [output / "summary.json", output / "telemetry.jsonl"]
    results += sorted(output.glob("opengl/*/*.png"))
    record["results"] = {path.relative_to(output).as_posix(): sha256(path) for path in results}
    partial = output / "complete.tmp"
    partial.write_text(json.dumps(record, indent=2) + "\n")
    partial.replace(output / "complete.json")


def run_category(args: argparse.Namespace, daemon: subprocess.Popen, harness: dict) -> None:
    category, output = args.category, args.output
    state = wait_for_daemon(daemon, output)
    adapter = state["adapter"]["page"]
    images = HERE / f"native-images/{adapter['vendor']}-{adapter['architecture']}.json"
    if not images.is_file():
        sys.exit(f"No native images are listed for {adapter['vendor']}/{adapter['architecture']}")
    harness = harness | {f"native-images/{images.name}": sha256(images)}
    listed = json.loads(images.read_text())["images"].get(category)
    if not listed:
        sys.exit(f"{images.name} lists no category {category}")
    native = args.native / category
    verify_native_images(native, listed)

    started = time.monotonic()
    oiiotool = shutil.which("oiiotool")
    exit_code, results = render(args.blender_source, category, output, oiiotool)
    wall_ms = int((time.monotonic() - started) * 1000)
    if daemon.poll() is not None:
        sys.exit(f"The browser daemon stopped during the run. See {output / 'daemon.log'}")

    frames = output / "opengl" / category
    entry = {
        "category": category,
        "exitCode": exit_code,
        "wallMs": wall_ms,
        "vsReference": results,
        "vsNative526": compare_with_native(category, frames, native, listed, oiiotool),
        "telemetry": add_up_telemetry(output / "telemetry.jsonl"),
    }
    summary = {
        "blenderWasm": str(args.install / "blender.wasm"),
        "blenderSha256": state["blenderSha256"],
        "adapter": state["adapter"],
        "batch": True,
        "categories": [entry],
    }
    (output / "summary.json").write_text(json.dumps(summary, indent=2))
    record = {
        "category": category,
        "gpu": f"{adapter['vendor']}/{adapter['architecture']}",
        "browserVersion": state["browserVersion"],
        "guestSha256": state["blenderSha256"],
        "waffleOsSha256": state["waffleOsSha256"],
        "harness": harness,
    }
    write_record(output, record)
    for name in ("vsReference", "vsNative526"):
        print(f"{category} {name}: {entry[name]['passed']} passed, {entry[name]['failed']} failed")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("category", help="one directory of Blender's render tests, such as shadow")
    directories = {
        "--output": "new or empty directory for this run",
        "--native": "desktop Blender's images for this GPU, one directory per category",
        "--install": "installed Blender, from `bun scripts/cli.ts install`",
        "--blender-source": "Blender source with its test files linked",
        "--waffle-os": "built Waffle OS checkout, see README.md",
    }
    for name, description in directories.items():
        parser.add_argument(name, type=Path, required=True, metavar="DIR", help=description)
    args = parser.parse_args()
    if not shutil.which("oiiotool"):
        sys.exit("oiiotool is not on PATH")
    refuse_output(args.output, args.native)
    harness = {path.name: sha256(path) for path in (Path(__file__), LAUNCHER, DAEMON)}

    args.output.mkdir(parents=True, exist_ok=True)
    args.output = args.output.resolve()
    os.environ["WAFFLE_SCENE_OUTPUT"] = str(args.output)
    # Without --no-install a wrong --waffle-os would silently get another Playwright and browser.
    command = ["bun", "--no-install", str(DAEMON)]
    command += [str(args.install), str(args.waffle_os), str(args.output)]
    # The daemon stops when its input closes, which also happens if this script is killed.
    with (
        open(args.output / "daemon.log", "w") as log,
        subprocess.Popen(command, stdin=subprocess.PIPE, stdout=log, stderr=log) as daemon,
    ):
        run_category(args, daemon, harness)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
