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
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
LAUNCHER = HERE / "launch-blender.py"
DAEMON = HERE / "browser-daemon.ts"
WINK_LOG = HERE / "wink-log.ts"
TEST_INPUTS = HERE / "test-inputs.json"
SCENES_PER_LAUNCH = 5
LAST_BATCH = "<p>This page covers only the last batch of scenes. report.log has all of them.</p>"
# The files of Blender's test script that a run uses, besides the category's own directory.
DRIVER = (
    "tests/python/eevee_render_tests.py",
    "tests/python/modules/colored_print.py",
    "tests/python/modules/global_report.py",
    "tests/python/modules/gpu_info.py",
    "tests/python/modules/render_report.py",
)

RESULT = r"^\[\s+{}\s+\]\s+(\S.*)$"
FAILED = RESULT.format("FAILED").replace(r"(\S", r"(?!\d+ tests, listed below:)(\S")
OUTCOMES = {
    "passed": RESULT.format("OK"),
    "failed": FAILED,
    "verifyFailed": r"Render result is different from reference image\n" + FAILED[1:],
    "crashed": r"^ ?Crash running Blender\n" + FAILED[1:],
    "noOutput": r"No render result file found\n" + FAILED[1:],
}
# A crash that is not followed by a scene still counts, as a scene without a name.
CRASH = re.compile(f"^ ?Crash running Blender$(?:\\n{FAILED[1:]})?", re.MULTILINE)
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


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def refuse_output(output: Path, native: Path) -> None:
    if output.exists() and any(output.iterdir()):
        sys.exit(f"{output} is not empty. Use a new directory for each run.")
    parents = [path for path in output.resolve().parents if path.exists()]
    if native.exists() and any(path.samefile(native) for path in parents):
        sys.exit(f"{output} is inside the native images in {native}")


def verify_test_inputs(source: Path, category: str, pinned: dict[str, str]) -> None:
    """Stop unless the scenes, the reference images and Blender's test script are the pinned ones."""
    if category not in pinned:
        sys.exit(f"{TEST_INPUTS.name} lists no category {category}")
    directory = f"tests/files/render/{category}"
    scenes = [path for path in (source / directory).rglob("*") if path.is_file()]
    names = [f"{directory}/{path.relative_to(source / directory).as_posix()}" for path in scenes]
    present = [name for name in sorted((*DRIVER, *names)) if (source / name).is_file()]
    lines = [f"{sha256((source / name).read_bytes())}  {name}\n" for name in present]
    if sha256("".join(lines).encode()) != pinned[category]:
        sys.exit(f"{source} does not hold the pinned test files for {category}")


def verify_native_images(directory: Path, listed: dict[str, str]) -> None:
    """Stop unless the directory holds exactly the listed images."""
    found = {image.stem: sha256(image.read_bytes()) for image in directory.glob("*.png")}
    problems = [f"missing {name}" for name in sorted(listed.keys() - found.keys())]
    problems += [f"unexpected {name}" for name in sorted(found.keys() - listed.keys())]
    both = sorted(listed.keys() & found.keys())
    problems += [f"changed {name}" for name in both if found[name] != listed[name]]
    if problems:
        sys.exit(f"Wrong native images in {directory}: {', '.join(problems)}")


def wait_for_daemon(daemon: subprocess.Popen, output: Path) -> dict:
    state = output / "daemon.json"
    while not state.is_file():
        if daemon.poll() is not None:
            sys.exit(f"The browser did not start:\n{(output / 'daemon.log').read_text()}")
        time.sleep(0.2)
    return json.loads(state.read_text())


def read_launches(port: int, output: Path) -> list[dict]:
    """What the daemon ran. It has stopped if the browser did, or if a launch never finished."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/launches") as response:
            return json.load(response)
    except OSError:
        sys.exit(f"The browser stopped during the run. See {output / 'daemon.log'}")


def verify_frames(launches: list[dict], frames: Path) -> dict[str, str]:
    """Stop unless the frames on disk are the last ones Blender returned. Return their hashes."""
    returned = {}
    for launch in launches:
        for blend in launch["blends"]:
            returned.pop(Path(blend).stem, None)
        returned |= launch["frames"]
    found = {frame.stem: sha256(frame.read_bytes()) for frame in frames.glob("*.png")}
    changed = sorted(name for name, _ in found.items() ^ returned.items())
    if changed:
        sys.exit(f"The frames of {', '.join(dict.fromkeys(changed))} changed after they rendered")
    return found


def verify_launches(
    launches: list[dict], scenes: list[str], batches: int, reported: list[str]
) -> None:
    """Stop if a launcher was lost, which Blender's script reports as a crash of a scene."""
    waiting, crashed = set(scenes), []
    for launch in launches:
        launched = [Path(blend).stem for blend in launch["blends"]]
        waiting -= set(launched)
        missing = [name for name in launched if name not in launch["frames"]]
        if launch["exitCode"] and missing:
            # Blender's script reports the first missing frame and launches what follows again.
            crashed.append(missing[0])
    if waiting:
        sys.exit(f"The browser was never asked to render {', '.join(sorted(waiting))}")
    if sum(not launch["blends"] for launch in launches) < batches:
        sys.exit("The browser was never asked for the GPU of some scenes")
    if sorted(reported) != sorted(crashed) or not set(reported) <= set(scenes):
        sys.exit(f"Blender's script reported crashes of {reported}, but the browser had {crashed}")


def find_scenes(source: Path, category: str) -> list[str]:
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(source / "tests/python"))
    import eevee_render_tests
    from modules import render_report

    blocklist = eevee_render_tests.BLOCKLIST + eevee_render_tests.BLOCKLIST_OPENGL
    scenes = str(source / "tests/files/render" / category)
    return sorted(Path(blend).stem for blend in render_report.blend_list(scenes, blocklist, ""))


def read_report(report: str) -> dict:
    results = {}
    for outcome, pattern in OUTCOMES.items():
        reported = re.findall(pattern, report, re.MULTILINE)
        tests = sorted({TEMPORARY_FRAME.sub(r"\1", name) for name in reported})
        results |= {outcome: len(tests), f"{outcome}Tests": tests}
    return results


def render(
    source: Path, category: str, batches: list[list[str]], output: Path, oiiotool: str, port: int
) -> tuple[int, dict, list[str]]:
    """Run Blender's test script on each batch. Return its exit code, results and crashes."""
    tests = source / "tests/python"
    scenes = source / "tests/files/render" / category
    command = [sys.executable, str(tests / "eevee_render_tests.py"), "--batch"]
    command += ["--blender", str(LAUNCHER), "--testdir", str(scenes), "--outdir", str(output)]
    command += ["--oiiotool", oiiotool, "--gpu-backend", "opengl"]
    # Settings meant for Blender's own test runs can rewrite its references or skip scenes.
    inherited = {k: v for k, v in os.environ.items() if not k.startswith("BLENDER_")}
    exit_code, reports = 0, []
    for batch in batches:
        # The filter takes patterns, and excludes what follows a hyphen.
        selected = ":".join(batch).replace("-", "?")
        env = inherited | {"BLENDER_TEST_FILTER": selected, "WAFFLE_SCENE_PORT": str(port)}
        run = subprocess.run(command, env=env, stdout=subprocess.PIPE, text=True, check=False)
        exit_code = run.returncode or exit_code
        reports.append(run.stdout)
    if len(batches) > 1:
        # Blender's script writes both pages again for each batch.
        for page in (output / "opengl/report.html", output.with_name("report.html")):
            page.write_text(page.read_text().replace("</h1>", f"</h1>\n{LAST_BATCH}"))
    report = "\n".join(reports)
    (output / "report.log").write_text(report)
    results = read_report(report)
    skipped = set().union(*batches).difference(results["passedTests"], results["failedTests"])
    if skipped or not batches:
        sys.exit(
            f"Blender's script reported no result for {', '.join(sorted(skipped)) or category}"
        )
    return exit_code, results, CRASH.findall(report)


def find_failing_pixels(
    image: Path, frame: Path, threshold: str, oiiotool: str
) -> list[tuple[int, int]]:
    """The x and y of each pixel over the threshold, by the arithmetic of oiiotool's --diff."""
    mask = frame.with_suffix(".pgm")
    command = [oiiotool, str(image), str(frame), "--absdiff", "--subc", threshold, "--maxchan"]
    command += ["--mulc", "1e12", "--clamp", "-o:type=uint8", str(mask)]
    subprocess.run(command, check=True)
    _, width, _, _, values = mask.read_bytes().split(maxsplit=4)
    mask.unlink()
    failing = [index for index, value in enumerate(values) if value]
    return [(index % int(width), index // int(width)) for index in failing]


def read_shape(path: Path, oiiotool: str) -> str | None:
    """The size and channel count of an image, or None if it cannot be read to the end."""
    command = [oiiotool, str(path), "--echo", "{TOP.geom} with {TOP.nchannels} channels"]
    run = subprocess.run(command, stdout=subprocess.PIPE, text=True, check=False)
    return run.stdout.strip() if run.returncode == 0 else None


def find_obstacle(image: Path, frame: Path, oiiotool: str) -> str | None:
    """Why the two cannot be compared. oiiotool would fill what one of them lacks with black."""
    expected, found = read_shape(image, oiiotool), read_shape(frame, oiiotool)
    if found is None:
        return "the frame cannot be read"
    if expected is None:
        return "the image cannot be read"
    return None if found == expected else f"the frame is {found}, the image is {expected}"


def compare(image: Path, frame: Path, category: str, oiiotool: str) -> dict:
    """Compare a frame with an image as Blender's script does, and record which pixels fail."""
    obstacle = find_obstacle(image, frame, oiiotool)
    if obstacle:
        return {
            "image": sha256(image.read_bytes()),
            "incomparable": obstacle,
            "passed": False,
            "maxError": None,
            "failingPixels": 0,
            "failingPixelsSha256": sha256(b""),
        }
    percent, difference = LIMITS.get(category, DEFAULT_LIMITS)
    threshold = str(difference / 255)
    command = [oiiotool, str(image), str(frame), "--fail", threshold]
    command += ["--failpercent", str(percent), "--diff"]
    output = {"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT, "text": True}
    run = subprocess.run(command, **output, check=False)
    largest = re.search(r"Max error\s*=\s*(\S+)", run.stdout)
    over = re.findall(r"(\d+) pixels .* over \S+", run.stdout)
    failing = int(over[-1]) if over else 0
    pixels = find_failing_pixels(image, frame, threshold, oiiotool) if failing else []
    if len(pixels) != failing:
        sys.exit(f"{frame.stem} has {failing} failing pixels, but {len(pixels)} were found")
    return {
        "image": sha256(image.read_bytes()),
        "incomparable": None,
        "passed": run.returncode == 0,
        "maxError": float(largest.group(1)) if largest else None,
        "failingPixels": failing,
        "failingPixelsSha256": sha256("".join(f"{x} {y}\n" for x, y in pixels).encode()),
    }


def compare_frames(
    category: str, frames: Path, native: Path, listed: dict[str, str], results: dict, oiiotool: str
) -> dict:
    """Compare every frame with its reference image, and with its native image if there is one."""
    comparisons = {}
    for frame in sorted(frames.glob("*.png")):
        # Blender's script puts the reference images it compared with in this directory.
        reference = compare(frames / "ref" / frame.name, frame, category, oiiotool)
        verdict = "passedTests" if reference["passed"] else "verifyFailedTests"
        # Blender's script can pass a frame of another size, so its verdict on those is not used.
        if not reference["incomparable"] and frame.stem not in results[verdict]:
            sys.exit(f"Blender's script does not agree with the comparison of {frame.stem}")
        comparisons[frame.stem] = {"reference": reference, "native": None}
        if frame.stem not in listed:
            continue
        compared = compare(native / frame.name, frame, category, oiiotool)
        if compared["image"] != listed[frame.stem]:
            sys.exit(f"Wrong native images in {native}: changed {frame.stem}")
        comparisons[frame.stem]["native"] = compared
    return comparisons


def add_up_telemetry(launches: list[dict]) -> dict:
    counters = {name: name for name in ("webgpuErrors", "bindFailed", "drawDeclined")}
    counters |= {"pageErrors": "pageErrorCount", "timedOut": "timedOut", "crashed": "crashed"}
    totals = {total: sum(launch[name] for launch in launches) for total, name in counters.items()}
    return {"invocations": len(launches)} | totals


def write_file(path: Path, text: str) -> str:
    """Write a file in one step and return its hash."""
    partial = path.with_suffix(".tmp")
    partial.write_text(text)
    partial.replace(path)
    return sha256(text.encode())


def run_category(
    args: argparse.Namespace, daemon: subprocess.Popen, output: Path, harness: dict
) -> None:
    category, source = args.category, args.blender_source
    inputs = json.loads(TEST_INPUTS.read_text())["categories"]
    state = wait_for_daemon(daemon, output)
    adapter = state["adapter"]["page"]
    images = HERE / f"native-images/{adapter['vendor']}-{adapter['architecture']}.json"
    if not images.is_file():
        sys.exit(f"No native images are listed for {adapter['vendor']}/{adapter['architecture']}")
    harness = harness | {f"native-images/{images.name}": sha256(images.read_bytes())}
    listed = json.loads(images.read_text())["images"][category]
    native = args.native / category
    verify_native_images(native, listed)

    started = time.monotonic()
    oiiotool = shutil.which("oiiotool")
    version = subprocess.check_output([oiiotool, "--version"], text=True).strip()
    scenes = find_scenes(source, category)
    starts = range(0, len(scenes), SCENES_PER_LAUNCH)
    batches = [scenes[start : start + SCENES_PER_LAUNCH] for start in starts]
    exit_code, results, crashes = render(source, category, batches, output, oiiotool, state["port"])
    wall_ms = int((time.monotonic() - started) * 1000)
    launches = read_launches(state["port"], output)
    verify_launches(launches, scenes, len(batches), crashes)
    frames = output / "opengl" / category
    comparisons = compare_frames(category, frames, native, listed, results, oiiotool)
    entry = {
        "category": category,
        "exitCode": exit_code,
        "wallMs": wall_ms,
        "vsReference": results,
        "comparisons": comparisons,
        "telemetry": add_up_telemetry(launches),
    }
    summary = {
        "blenderWasm": str(args.install / "blender.wasm"),
        "blenderSha256": state["guestSha256"],
        "adapter": state["adapter"],
        "batch": True,
        "categories": [entry],
    }

    verify_test_inputs(source, category, inputs)
    rendered = verify_frames(launches, frames)
    telemetry = [{k: v for k, v in launch.items() if k != "frames"} for launch in launches]
    lines = "".join(json.dumps(launch) + "\n" for launch in telemetry)
    files = {
        "summary.json": write_file(output / "summary.json", json.dumps(summary, indent=2)),
        "telemetry.jsonl": write_file(output / "telemetry.jsonl", lines),
    }
    files |= {f"opengl/{category}/{name}.png": rendered[name] for name in sorted(rendered)}
    builds = ("browserVersion", "guestSha256", "resourcesSha256", "waffleOsSha256")
    record = {
        "category": category,
        "gpu": f"{adapter['vendor']}/{adapter['architecture']}",
        **{name: state[name] for name in builds},
        "oiiotoolVersion": version,
        "harness": harness,
        "results": files,
    }
    write_file(output / "complete.json", json.dumps(record, indent=2) + "\n")
    print(f"{category} reference: {results['passed']} passed, {results['failed']} failed")
    native_passes = [sides["native"]["passed"] for sides in comparisons.values() if sides["native"]]
    print(f"{category} native: {sum(native_passes)} of {len(native_passes)} passed")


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
    scripts = (Path(__file__), LAUNCHER, DAEMON, WINK_LOG, TEST_INPUTS)
    harness = {path.name: sha256(path.read_bytes()) for path in scripts}
    args.blender_source = args.blender_source.resolve()
    verify_test_inputs(
        args.blender_source, args.category, json.loads(TEST_INPUTS.read_text())["categories"]
    )

    output = args.output.resolve()
    unfinished = output.with_name(f"{output.name}.unfinished-{os.getpid()}")
    unfinished.mkdir(parents=True)
    print(f"Rendering into {unfinished}. If the run stops, list that directory.", flush=True)
    # Without --no-install a wrong --waffle-os would silently get another Playwright and browser.
    command = ["bun", "--no-install", str(DAEMON), str(args.install), str(args.waffle_os)]
    command += [str(args.blender_source), args.category, str(unfinished)]
    # The daemon stops when its input closes, which also happens if this script is killed.
    with (
        open(unfinished / "daemon.log", "w") as log,
        subprocess.Popen(command, stdin=subprocess.PIPE, stdout=log, stderr=log) as daemon,
    ):
        run_category(args, daemon, unfinished, harness)
    unfinished.rename(output)
    # Blender's script writes this page next to the folder, with a link to where it rendered.
    page = output.with_name("report.html")
    page.write_text(page.read_text().replace(unfinished.name, output.name))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
