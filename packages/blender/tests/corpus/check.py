"""Open each named file and compare it with the fingerprint another build wrote."""

import json
import os
import sys

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fingerprint import fingerprint

DIRECTORY, *PAIRS = sys.argv[sys.argv.index("--") + 1 :]


def check(file_name, expected_name):
    bpy.ops.wm.open_mainfile(filepath=os.path.join(DIRECTORY, file_name + ".blend"))
    with open(os.path.join(DIRECTORY, expected_name + ".json"), encoding="utf-8") as file:
        expected = json.load(file)
    # Through JSON, so tuples and lists compare equal.
    actual = json.loads(json.dumps(fingerprint()))
    for kind, blocks in expected.items():
        assert actual[kind] == blocks, f"{file_name} {kind}:\n{actual[kind]}\nnot\n{blocks}"
    print("SAME", file_name)


for pair in PAIRS:
    check(*pair.split("="))
