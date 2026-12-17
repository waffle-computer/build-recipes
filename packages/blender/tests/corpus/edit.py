"""Open each named file, change it, save it as `<name>-edited` and describe the result."""

import os
import sys

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fingerprint import write_fingerprint

DIRECTORY, *NAMES = sys.argv[sys.argv.index("--") + 1 :]


def change_file():
    for mesh in bpy.data.meshes:
        if not mesh.library:
            mesh.vertices[0].co.z += 0.5
    bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=8, location=(0, 0, 9))
    bpy.context.object.name = "Added"
    weights = bpy.context.object.data.attributes.new("weight", "FLOAT", "POINT")
    weights.data[5].value = 2.5


for name in NAMES:
    bpy.ops.wm.open_mainfile(filepath=os.path.join(DIRECTORY, name + ".blend"))
    change_file()
    edited = name + "-edited"
    path = os.path.join(DIRECTORY, edited + ".blend")
    bpy.ops.wm.save_as_mainfile(filepath=path)
    bpy.ops.wm.open_mainfile(filepath=path)
    write_fingerprint(DIRECTORY, edited)
