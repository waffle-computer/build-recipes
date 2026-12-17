"""Create and edit more than 256 meshes, then undo and redo every step, comparing each state."""

import array
import hashlib

import bpy

MESHES = 320
UNDO_STEPS = 256
MINIMUM_UNDONE = 200
# The first meshes share undo steps, so the last ones fill the undo history.
MESHES_WITH_OWN_STEP = 200


def mesh_state(mesh):
    coordinates = array.array("f", [0.0]) * (len(mesh.vertices) * 3)
    mesh.vertices.foreach_get("co", coordinates)
    weights = mesh.attributes["weight"].data
    values = array.array("f", [0.0]) * len(weights)
    weights.foreach_get("value", values)
    return hashlib.sha256(coordinates.tobytes() + values.tobytes()).hexdigest()


def state():
    meshes = [item for item in bpy.data.objects if item.name.startswith("Mesh")]
    return {item.name: mesh_state(item.data) for item in meshes}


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


def step_through(states, position, direction, step):
    """Take undo or redo steps until there are no more, and return the last position."""
    while step.poll():
        step()
        position += direction
        assert state() == states[position], f"state {position} differs"
    return position


bpy.context.preferences.edit.undo_steps = UNDO_STEPS
bpy.ops.ed.undo_push(message="start")
history = [state()]
for number in range(MESHES):
    add_mesh(number)
    if number > 5:
        edit_mesh(number * 7 % number)
    if number % 2 or number > MESHES - MESHES_WITH_OWN_STEP:
        bpy.ops.ed.undo_push(message="step %d" % number)
        history.append(state())

newest = len(history) - 1
oldest = step_through(history, newest, -1, bpy.ops.ed.undo)
assert newest - oldest > MINIMUM_UNDONE, f"undid only {newest - oldest} steps"
assert step_through(history, oldest, 1, bpy.ops.ed.redo) == newest
print("Undid and redid", newest - oldest, "steps over", len(bpy.data.meshes), "meshes")
