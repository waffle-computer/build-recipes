"""Describe the open .blend file by its contents, so two builds can compare what they read."""

import array
import hashlib
import json
import os

import bpy

# How to read each attribute type: the property that holds it, and whether that is a vector.
ATTRIBUTE_VALUES = {
    "FLOAT": ("value", False),
    "INT": ("value", False),
    "BOOLEAN": ("value", False),
    "FLOAT2": ("vector", True),
    "FLOAT_VECTOR": ("vector", True),
    "FLOAT_COLOR": ("color", True),
}
BONE_DIGITS = 6


def digest(data):
    return hashlib.sha256(data).hexdigest()[:16]


def coordinates(points):
    values = array.array("f", [0.0]) * (len(points) * 3)
    points.foreach_get("co", values)
    return digest(values.tobytes())


def library(data_block):
    return os.path.basename(data_block.library.filepath) if data_block.library else None


def named(data_blocks, describe):
    return {repr((block.name, library(block))): describe(block) for block in data_blocks}


def attribute(layer):
    if layer.data_type not in ATTRIBUTE_VALUES:
        return [layer.data_type, layer.domain, len(layer.data)]
    name, is_vector = ATTRIBUTE_VALUES[layer.data_type]
    values = [getattr(item, name) for item in layer.data]
    if is_vector:
        values = [tuple(value) for value in values]
    return [layer.data_type, layer.domain, digest(repr(values).encode())]


def mesh(block):
    return {
        "counts": [len(block.vertices), len(block.edges), len(block.polygons)],
        "vertices": coordinates(block.vertices),
        # Names that start with a dot are Blender's own caches.
        "attributes": {a.name: attribute(a) for a in block.attributes if a.name[:1] != "."},
        "materials": [material and material.name for material in block.materials],
    }


def object_(block):
    return {
        "type": block.type,
        "data": block.data and block.data.name,
        "parent": block.parent and block.parent.name,
        "instance_collection": block.instance_collection and block.instance_collection.name,
        "lightgroup": block.lightgroup,
        "light_linking": [
            block.light_linking.receiver_collection
            and block.light_linking.receiver_collection.name,
            block.light_linking.blocker_collection and block.light_linking.blocker_collection.name,
        ],
        "matrix": [list(row) for row in block.matrix_basis],
        "modifiers": [[modifier.name, modifier.type] for modifier in block.modifiers],
        "vertex_groups": [group.name for group in block.vertex_groups],
        "properties": sorted((key, str(block[key])) for key in block.keys()),
        "constraints": [
            [constraint.name, constraint.type, constraint.target and constraint.target.name]
            for constraint in block.constraints
            if hasattr(constraint, "target")
        ],
    }


def node_tree(tree):
    if tree is None:
        return None
    links = [
        [link.from_node.name, link.from_socket.name, link.to_node.name, link.to_socket.name]
        for link in tree.links
    ]
    return {"nodes": [[node.bl_idname, node.name] for node in tree.nodes], "links": links}


def spline(item):
    handles = [[list(point.co), list(point.handle_left)] for point in item.bezier_points]
    return [item.type, [list(point.co) for point in item.points], handles]


def grease_pencil_frame(frame):
    strokes = frame.drawing.strokes
    return [frame.frame_number, [[list(p.position) for p in stroke.points] for stroke in strokes]]


def grease_pencil(block):
    return [[layer.name, list(map(grease_pencil_frame, layer.frames))] for layer in block.layers]


def action(block):
    bags = [bag for layer in block.layers for strip in layer.strips for bag in strip.channelbags]
    return [
        [curve.data_path, curve.array_index, [list(key.co) for key in curve.keyframe_points]]
        for bag in bags
        for curve in bag.fcurves
    ]


def image(block):
    return [list(block.size), block.packed_file and digest(block.packed_file.data)]


def bone(item):
    head = [round(value, BONE_DIGITS) for value in item.head_local]
    return [item.name, item.parent and item.parent.name, head]


def collection(block):
    return [sorted(o.name for o in block.objects), sorted(c.name for c in block.children)]


def scene(block):
    objects = sorted(o.name for o in block.collection.all_objects)
    return [objects, block.render.resolution_x, block.frame_end]


def fingerprint():
    data = bpy.data
    curves = [curve for curve in data.curves if hasattr(curve, "splines")]
    return {
        "meshes": named(data.meshes, mesh),
        "objects": named(data.objects, object_),
        "materials": named(data.materials, lambda block: node_tree(block.node_tree)),
        "node_groups": named(data.node_groups, node_tree),
        "curves": named(curves, lambda block: [spline(item) for item in block.splines]),
        "grease_pencils": named(data.grease_pencils, grease_pencil),
        "actions": named(data.actions, action),
        "images": named(data.images, image),
        "texts": named(data.texts, lambda block: block.as_string()),
        "armatures": named(data.armatures, lambda block: [bone(item) for item in block.bones]),
        "shape_keys": named(
            data.shape_keys,
            lambda block: [[key.name, coordinates(key.data)] for key in block.key_blocks],
        ),
        "collections": named(data.collections, collection),
        "scenes": named(data.scenes, scene),
        "libraries": sorted(os.path.basename(item.filepath) for item in data.libraries),
    }


def write_fingerprint(directory, name):
    with open(os.path.join(directory, name + ".json"), "w", encoding="utf-8") as file:
        json.dump(fingerprint(), file, indent=1, sort_keys=True)
