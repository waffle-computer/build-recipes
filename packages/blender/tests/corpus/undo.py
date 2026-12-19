"""Create and edit 320 meshes, then undo and redo every step, comparing each state."""

import array
import hashlib

import bpy

MESHES = 320
UNDO_STEPS = 256
BATCH_SIZE = 4


def mesh_state(mesh):
    coordinates = array.array("f", [0.0]) * (len(mesh.vertices) * 3)
    mesh.vertices.foreach_get("co", coordinates)
    weights = mesh.attributes["weight"].data
    values = array.array("f", [0.0]) * len(weights)
    weights.foreach_get("value", values)
    return hashlib.sha256(coordinates).digest(), hashlib.sha256(values).digest()


def state():
    meshes = {}
    for item in bpy.data.objects:
        if not item.name.startswith("Mesh"):
            continue
        assert item.data.name == item.name, f"{item.name} points to {item.data.name}"
        meshes[item.name] = mesh_state(item.data)
    return meshes


def add_mesh(index):
    side = 3 + index % 9
    points = [(x, y, index * 0.01) for x in range(side) for y in range(side)]
    corners = [x * side + y for x in range(side - 1) for y in range(side - 1)]
    faces = [(c, c + 1, c + side + 1, c + side) for c in corners]
    mesh = bpy.data.meshes.new("Mesh%d" % index)
    mesh.from_pydata(points, [], faces)
    weights = mesh.attributes.new("weight", "FLOAT", "POINT")
    weights.data.foreach_set("value", [index + i * 0.25 for i in range(len(points))])
    bpy.context.collection.objects.link(bpy.data.objects.new(mesh.name, mesh))


def edit_mesh(index):
    mesh = bpy.data.objects["Mesh%d" % index].data
    mesh.vertices[0].co.x += 1
    mesh.attributes["weight"].data[1].value -= 3


def record(history, message):
    result = bpy.ops.ed.undo_push(message=message)
    assert result == {"FINISHED"}, result
    history.append(state())


def record_batches(history, operation):
    for start in range(0, MESHES, BATCH_SIZE):
        for index in range(start, min(start + BATCH_SIZE, MESHES)):
            operation(index)
        record(history, f"{operation.__name__} {start}")


def check_edits(before, after):
    assert len(before) == MESHES and before.keys() == after.keys()
    for name, (vertices, weights) in before.items():
        new_vertices, new_weights = after[name]
        assert vertices != new_vertices and weights != new_weights, f"incomplete edit of {name}"


def replay(history, positions, step):
    for position in positions:
        assert step.poll(), f"{step.idname()} unavailable before state {position}"
        result = step()
        assert result == {"FINISHED"}, result
        assert state() == history[position], f"{step.idname()} state {position} differs"


preferences = bpy.context.preferences.edit
preferences.undo_steps = UNDO_STEPS
history = []
record(history, "start")
record_batches(history, add_mesh)
created = history[-1]
record_batches(history, edit_mesh)
check_edits(created, history[-1])

steps = len(history) - 1
assert steps <= preferences.undo_steps, f"{steps} steps exceed history limit {preferences.undo_steps}"
replay(history, range(steps - 1, -1, -1), bpy.ops.ed.undo)
replay(history, range(1, steps + 1), bpy.ops.ed.redo)
print("Undid and redid", steps, "steps over", len(created), "edited meshes")
