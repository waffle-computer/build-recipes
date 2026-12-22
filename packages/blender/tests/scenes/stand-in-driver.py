"""Stands in for Blender's eevee_render_tests.py in run-scenes.test.ts.

It probes the GPU, reruns what a failed launch left, and reports the way Blender's script does.
"""

import argparse
import filecmp
import os
import shutil
import signal
import subprocess
import sys
import time

from modules.render_report import blend_list

BLOCKLIST, BLOCKLIST_OPENGL = [], []


launches = 0


def launch(command):
    """Return the exit code. A test can kill the nth launch, probe included, before or after it."""
    global launches
    launches += 1
    if os.environ.get("LOSE_LAUNCH") == str(launches):
        return -signal.SIGKILL
    exit_code = subprocess.run(command, check=False).returncode
    return -signal.SIGKILL if os.environ.get("LOSE_ANSWER") == str(launches) else exit_code


def is_rendered(frame):
    return os.path.exists(frame) and os.path.getsize(frame) > 0


def probe(blender):
    script = os.path.join(os.path.dirname(__file__), "modules", "gpu_info.py")
    command = [blender, "--background", "--python", script]
    if not os.environ.get("ABANDON_PROBE"):
        launch(command)
        return
    abandoned = subprocess.Popen(command)
    while not os.path.exists(os.environ["REPLAY"] + ".fault"):
        time.sleep(0.01)
    abandoned.kill()
    abandoned.wait()


def render(blender, blends, temporary):
    """Return the outcome of each scene."""
    outcomes, remaining = {}, list(blends)
    while remaining:
        command = [blender, "--background"]
        for blend in remaining:
            if os.path.exists(temporary[blend] + "0001.png"):
                os.remove(temporary[blend] + "0001.png")
            command += [blend, "-P", os.path.realpath(__file__), "-o", temporary[blend], "-f", "1"]
        crashed = launch(command) != 0
        while remaining:
            blend = remaining.pop(0)
            if is_rendered(temporary[blend] + "0001.png"):
                outcomes[blend] = "OK"
                continue
            outcomes[blend] = "CRASH" if crashed else "NO OUTPUT"
            if crashed:
                break
    return outcomes


def main():
    parser = argparse.ArgumentParser()
    for name in ("--blender", "--testdir", "--outdir"):
        parser.add_argument(name)
    args, _ = parser.parse_known_args()
    if os.environ.get("KILL"):
        os.kill(os.getppid(), signal.SIGKILL)
        return 1
    probe(args.blender)
    frames = os.path.join(args.outdir, "opengl", os.path.basename(args.testdir))
    references = os.path.join(frames, "ref")
    os.makedirs(references, exist_ok=True)
    names, temporary = {}, {}
    for blend in sorted(blend_list(args.testdir, [], os.environ["BLENDER_TEST_FILTER"])):
        name = os.path.splitext(os.path.basename(blend))[0]
        if name == os.environ.get("SKIP"):
            continue
        names[blend] = name
        temporary[blend] = os.path.join(args.outdir, "opengl", "tmp_" + name)
    color = "\033[00;32m" if os.environ.get("BLENDER_TEST_COLOR") else ""
    link = f'<h1>Reports</h1><a href="{os.path.basename(args.outdir)}/opengl/report.html">'
    for path, text in (("../report.html", link), ("opengl/report.html", "<h1>Eevee</h1>")):
        with open(os.path.join(args.outdir, path), "w") as page:
            page.write(text)
    failed = []
    for blend, outcome in render(args.blender, names, temporary).items():
        name, frame = names[blend], temporary[blend] + "0001.png"
        reference = os.path.join(references, name + ".png")
        shutil.copy(os.path.join(args.testdir, "eevee_renders", name + ".png"), reference)
        if outcome == "OK":
            differs = not filecmp.cmp(reference, frame, shallow=False)
            shutil.move(frame, os.path.join(frames, name + ".png"))
            if not differs or name == os.environ.get("OVERLOOK"):
                print(f"{color}[       OK ] {name}")
                continue
            outcome = "VERIFY"
        failed.append(name)
        if outcome == "VERIFY":
            print(f"Render result is different from reference image\n[ FAILED   ] {name}")
        elif outcome == "CRASH":
            print(f" Crash running Blender\n[ FAILED   ] {name}")
        else:
            print(f" No render result file found\n[ FAILED   ] {frame}")
    if os.environ.get("BLENDER_TEST_UPDATE"):
        shutil.copytree(frames, os.path.join(args.testdir, "eevee_renders"), dirs_exist_ok=True)
    if failed:
        print(f"[ FAILED   ] {len(failed)} tests, listed below:")
        print("".join(f"[ FAILED   ] {name}\n" for name in failed))
    return int(bool(failed))


if __name__ == "__main__":
    sys.exit(main())
