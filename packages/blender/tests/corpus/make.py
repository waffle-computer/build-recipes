"""Create the corpus: `C` linked by `B` linked by `A`, and one file with many kinds of data."""

import os
import sys

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fingerprint import write_fingerprint

DIRECTORY = sys.argv[sys.argv.index("--") + 1]
BULK_MESHES = 40


def start_file():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def save(name):
    path = os.path.join(DIRECTORY, name + ".blend")
    bpy.ops.wm.save_as_mainfile(filepath=path, compress=True)
    bpy.ops.wm.open_mainfile(filepath=path)
    write_fingerprint(DIRECTORY, name)


def link(name, **kinds):
    path = os.path.join(DIRECTORY, name + ".blend")
    with bpy.data.libraries.load(path, link=True, relative=True) as (_, wanted):
        for kind, names in kinds.items():
            setattr(wanted, kind, names)


def add_cube(name, size=2):
    bpy.ops.mesh.primitive_cube_add(size=size)
    cube = bpy.context.object
    cube.name = name
    cube.data.name = name + "Mesh"
    return cube


def add_collection(name, *members):
    collection = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(collection)
    for member in members:
        collection.objects.link(member)
        if member.name in bpy.context.scene.collection.objects:
            bpy.context.scene.collection.objects.unlink(member)
    return collection


def add_instance(name, collection):
    instance = bpy.data.objects.new(name, None)
    instance.instance_type = "COLLECTION"
    instance.instance_collection = collection
    return instance


def make_innermost_library():
    start_file()
    material = bpy.data.materials.new("MatC")
    material.use_nodes = True
    tree = material.node_tree
    noise = tree.nodes.new("ShaderNodeTexNoise")
    surface = next(node for node in tree.nodes if node.type == "BSDF_PRINCIPLED")
    tree.links.new(noise.outputs["Color"], surface.inputs["Base Color"])
    cube = add_cube("ObjC")
    cube.data.materials.append(material)
    weights = cube.data.attributes.new("weight", "FLOAT", "POINT")
    for index, item in enumerate(weights.data):
        item.value = index * 0.5
    add_collection("ColC", cube)
    save("C")


def make_middle_library():
    start_file()
    link("C", collections=["ColC"], materials=["MatC"])
    cube = add_cube("ObjB", 3)
    cube.data.materials.append(bpy.data.materials["MatC"])
    add_collection("ColB", add_instance("InstB", bpy.data.collections["ColC"]), cube)
    save("B")


def make_outermost_file():
    start_file()
    link("B", collections=["ColB"], objects=["ObjB"])
    instance = add_instance("InstA", bpy.data.collections["ColB"])
    bpy.context.scene.collection.objects.link(instance)
    constraint = add_cube("ObjA").constraints.new("COPY_LOCATION")
    constraint.target = bpy.data.objects["ObjB"]
    save("A")


def add_animated_mesh():
    bpy.ops.mesh.primitive_monkey_add()
    monkey = bpy.context.object
    monkey["prop"] = 3
    monkey.modifiers.new("Subdivision", "SUBSURF")
    monkey.vertex_groups.new(name="Group").add(range(50), 0.25, "REPLACE")
    monkey.shape_key_add(name="Basis")
    monkey.shape_key_add(name="Key").data[0].co.x += 1
    monkey.data.uv_layers.new(name="UV")
    colors = monkey.data.color_attributes.new("Color", "FLOAT_COLOR", "CORNER")
    colors.data[3].color = (0.1, 0.2, 0.3, 1)
    monkey.keyframe_insert("location", frame=1)
    monkey.location.x = 5
    monkey.keyframe_insert("location", frame=20)
    monkey.driver_add("scale", 0).driver.expression = "1+frame*0.1"


def add_other_objects():
    bpy.ops.curve.primitive_bezier_circle_add()
    bpy.ops.curve.primitive_nurbs_path_add()
    bpy.ops.object.text_add()
    bpy.context.object.data.body = "héllo"
    bpy.ops.object.armature_add()
    bpy.ops.object.light_add(type="AREA")
    bpy.ops.object.camera_add()
    bpy.ops.object.metaball_add()
    bpy.ops.object.grease_pencil_add(type="STROKE")


def add_geometry_nodes():
    tree = bpy.data.node_groups.new("Nodes", "GeometryNodeTree")
    for direction in ("INPUT", "OUTPUT"):
        tree.interface.new_socket(
            "Geometry", in_out=direction, socket_type="NodeSocketGeometry"
        )
    start = tree.nodes.new("NodeGroupInput")
    transform = tree.nodes.new("GeometryNodeTransform")
    end = tree.nodes.new("NodeGroupOutput")
    tree.links.new(start.outputs[0], transform.inputs[0])
    tree.links.new(transform.outputs[0], end.inputs[0])
    add_cube("NodesCube").modifiers.new("Nodes", "NODES").node_group = tree


def add_packed_data():
    image = bpy.data.images.new("Image", 64, 32)
    image.pixels[0] = 0.5
    image.use_fake_user = True
    image.pack()
    bpy.data.texts.new("Text").write("line1\nline2")


def add_light_linking():
    light = bpy.data.objects["Area"]
    receivers = bpy.data.collections.new("LightLinkReceivers")
    blockers = bpy.data.collections.new("ShadowLinkBlockers")
    receivers.objects.link(bpy.data.objects["Suzanne"])
    blockers.objects.link(bpy.data.objects["NodesCube"])
    light.light_linking.receiver_collection = receivers
    light.light_linking.blocker_collection = blockers
    light.lightgroup = "KeyGroup"


def make_varied_file():
    start_file()
    add_animated_mesh()
    add_other_objects()
    add_geometry_nodes()
    add_light_linking()
    add_packed_data()
    for index in range(BULK_MESHES):
        add_cube("Bulk%02d" % index, 1 + index * 0.1).location = (index, 0, 0)
    save("varied")


make_innermost_library()
make_middle_library()
make_outermost_file()
make_varied_file()
