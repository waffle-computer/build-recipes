"""Stands in for Blender's eevee_render_tests.py in run-scenes.test.ts.

It probes the GPU, reruns what a failed launch left, and reports the way Blender's script does.
"""

import argparse
import os
import shutil
import signal
import subprocess
import sys
import time

from modules.render_report import blend_list

BLOCKLIST, BLOCKLIST_OPENGL = [], []


launches = 0


def is_lost():
    """Whether this launch, counted from the probe, ends before it reaches the daemon."""
    global launches
    launches += 1
    return os.environ.get("LOSE_LAUNCH") == str(launches)


def is_rendered(frame):
    return os.path.exists(frame) and os.path.getsize(frame) > 0


def probe(blender):
    if is_lost():
        return
    script = os.path.join(os.path.dirname(__file__), "modules", "gpu_info.py")
    launch = subprocess.Popen([blender, "--background", "--python", script])
    if os.environ.get("ABANDON_PROBE"):
        while not os.path.exists(os.environ["REPLAY"] + ".fault"):
            time.sleep(0.01)
        launch.kill()
    launch.wait()


def render(blender, blends, temporary):
    """Return the outcome of each scene."""
    outcomes, remaining = {}, list(blends)
    while remaining:
        command = [blender, "--background"]
        for blend in remaining:
            if os.path.exists(temporary[blend] + "0001.png"):
                os.remove(temporary[blend] + "0001.png")
            command += [blend, "-P", os.path.realpath(__file__), "-o", temporary[blend], "-f", "1"]
        crashed = is_lost() or subprocess.run(command, check=False).returncode != 0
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
    os.makedirs(frames, exist_ok=True)
    names, temporary = {}, {}
    for blend in sorted(blend_list(args.testdir, [], os.environ["BLENDER_TEST_FILTER"])):
        name = os.path.splitext(os.path.basename(blend))[0]
        if name == os.environ.get("SKIP"):
            continue
        names[blend] = name
        temporary[blend] = os.path.join(args.outdir, "opengl", "tmp_" + name)
    color = "\033[00;32m" if os.environ.get("BLENDER_TEST_COLOR") else ""
    with open(args.outdir + "/../report.html", "w") as page:
        page.write(f'<a href="{os.path.basename(args.outdir)}/opengl/report.html">')
    failed = []
    for blend, outcome in render(args.blender, names, temporary).items():
        name, frame = names[blend], temporary[blend] + "0001.png"
        if outcome == "OK":
            shutil.move(frame, os.path.join(frames, name + ".png"))
            print(f"{color}[       OK ] {name}")
            continue
        failed.append(name)
        if outcome == "CRASH":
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
