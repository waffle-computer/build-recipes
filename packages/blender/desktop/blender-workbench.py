"""Read Blender state in the UI and check the same saved model in desktop Blender."""

import json
import os
import sys
from pathlib import Path

import bmesh
import bpy
from bpy_extras.view3d_utils import location_3d_to_region_2d
from mathutils import Vector

VERSION = (5, 2, 6)
CUBE = "Cube"
EDIT = "EDIT"
VIEW = "VIEW_3D"
WINDOW = "WINDOW"
TOP = Vector((0, 0, 1))
MARKER = "WORKBENCH "
SAMPLE_SECONDS = 0.1


def vector(values):
    return [round(value, 5) or 0 for value in values]


def transform(obj):
    return dict(location=vector(obj.location), rotation=vector(obj.rotation_euler),
                scale=vector(obj.scale))


def geometry(obj):
    if obj.mode == EDIT:
        mesh = bmesh.from_edit_mesh(obj.data)
        vertices, edges, faces = mesh.verts, mesh.edges, mesh.faces
    else:
        mesh = obj.data
        vertices, edges, faces = mesh.vertices, mesh.edges, mesh.polygons
    return dict(counts=[len(vertices), len(edges), len(faces)],
                points=sorted(vector(v.co) for v in vertices))


def model():
    return dict(objects={o.name: transform(o) for o in bpy.data.objects},
                meshes=len(bpy.data.meshes), cube=geometry(bpy.data.objects[CUBE]))


def check_file(expected):
    if not bpy.data.filepath:
        raise RuntimeError("Blender did not open the saved file")
    actual = model()
    if actual != json.loads(Path(expected).read_text()):
        raise ValueError(f"Saved model differs from the UI: {actual}")
    print("Desktop model matches", json.dumps(actual, sort_keys=True), flush=True)


def projection(window, area, view, cube):
    region = next(r for r in area.regions if r.type == WINDOW)
    # Region coordinates start at the lower left. Return fractions of the client canvas.
    def point(world):
        x, y = location_3d_to_region_2d(region, view, world)
        return [(x + region.x) / window.width, 1 - (y + region.y) / window.height]
    return dict(center=point(cube.location), top=point(cube.matrix_world @ TOP))


def observe(window):
    area = next(a for a in window.screen.areas if a.type == VIEW)
    space = area.spaces.active
    view = space.region_3d
    cube = bpy.data.objects[CUBE]
    faces = []
    if cube.mode == EDIT:
        mesh = bmesh.from_edit_mesh(cube.data)
        faces = sorted(vector(f.calc_center_median()) for f in mesh.faces if f.select)
    return dict(model=model(), mode=cube.mode, selected=cube.select_get(view_layer=window.view_layer),
                selection=list(window.scene.tool_settings.mesh_select_mode), faces=faces,
                rotation=vector(view.view_rotation), pivot=vector(view.view_location),
                distance=round(view.view_distance, 5), shading=space.shading.type,
                dirty=bpy.data.is_dirty, path=bpy.data.filepath,
                **projection(window, area, view, cube))


def sample_resources():
    # Waffle publishes the leader's observed Wasm linear size in stat field 23.
    # Field 20 counts threads. The command in parentheses may itself contain ')'.
    try:
        pid = os.getpid()
        row = Path(f"/proc/{pid}/stat").read_text()
        head, separator, tail = row.rpartition(") ")
        if not separator or not head.startswith(f"{pid} ("):
            raise ValueError("unexpected process row")
        fields = tail.split()  # field 3 (state) onwards
        threads, linear_bytes = int(fields[20 - 3]), int(fields[23 - 3])
    except (OSError, ValueError, IndexError):
        print("WORKBENCH_RESOURCE unavailable", flush=True)
        return
    print("WORKBENCH_RESOURCE", pid, threads, linear_bytes, flush=True)


def sample():
    global previous
    sample_resources()
    window = bpy.context.window_manager.windows[0]
    if window.modal_operators:
        return SAMPLE_SECONDS
    state = observe(window)
    if state != previous:
        print(MARKER + json.dumps(state, allow_nan=False), flush=True)
        previous = state
    return SAMPLE_SECONDS


def start():
    windows = bpy.context.window_manager.windows
    if not windows:
        return SAMPLE_SECONDS
    with bpy.context.temp_override(window=windows[0]):
        bpy.ops.wm.redraw_timer(type="DRAW_WIN_SWAP", iterations=1)
        # Give Ctrl+S a destination before any user edit. Never seed on reopen.
        if "--" in sys.argv:
            bpy.ops.wm.save_as_mainfile(filepath=sys.argv[-1])
    bpy.app.timers.register(sample)


if bpy.app.version != VERSION:
    raise RuntimeError(f"Expected {VERSION}, got {bpy.app.version}")
if bpy.app.background:
    check_file(sys.argv[-1])
else:
    previous = None
    bpy.context.preferences.view.show_splash = False
    bpy.context.preferences.view.use_save_prompt = True
    bpy.app.timers.register(start)
