import type { ExpectedFailure } from "./outcome.ts"

const NO_SEMAPHORES =
  "Python has no _multiprocessing: it needs named semaphores, which wasi-libc doesn't have yet. " +
  "The extensions add-on imports it, so that add-on can't register"
const MISSING_MULTIPROCESSING =
  "Unsupported platform for standard library module '_multiprocessing'"
const BOOLEAN_ORDER =
  "The float boolean solver walks tables keyed by pointers, so the order of its result depends on " +
  "memory addresses. It does on the desktop too"
const NO_NUMPY = "The test itself needs NumPy, which isn't bundled"
const NUMPY_IMPORT = "No module named 'numpy'"
const NO_OPENVDB = "OpenVDB is off, so there are no volume grids"
const NO_CYCLES = "Cycles is off"
const FONT_BUFFER_FAILURES = 80

/** Upstream tests that fail here, by their CTest name. */
export const EXPECTED_FAILURES: Readonly<Record<string, ExpectedFailure>> = {
  assets_remote_library_listing_downloader_test: {
    reason: NO_SEMAPHORES,
    error: MISSING_MULTIPROCESSING,
  },
  bl_node_link_drag: { reason: NO_CYCLES, cases: ["test_cycles_shader_nodes"] },
  bl_sculpt_automasking: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  bl_sculpt_brush_curve_presets: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  bl_sculpt_brushes: {
    reason: NO_NUMPY,
    cases: /^test_\w+_creates_valid_data/,
    caseError: `ModuleNotFoundError: ${NUMPY_IMPORT}`,
    error: "FAILED (errors=99, skipped=7)",
  },
  bl_sculpt_face_set: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  bl_sculpt_mask: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  bl_sculpt_mesh_filter: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  bl_vertex_paint_brushes: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  bl_voxel_remesh: { reason: NO_OPENVDB, cases: ["test_operator_remeshes_basic_cube"] },
  bl_voxel_remesh_compare: {
    reason: NO_OPENVDB,
    error: "Voxel remesher failed to create mesh",
  },
  bl_weight_paint_brushes: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  blendfile_header: {
    reason: "Expects the header of a file saved by a 64-bit build",
    cases: ["test_current"],
  },
  blendfile_versioning_28_over_128: {
    reason:
      "invalid_preview_rect_struct_type.blend is corrupt on purpose: its preview pixels claim a " +
      "type with pointers, which is smaller in memory here than on disk. A 64-bit build opens " +
      "the file, this one refuses it",
    error: "invalid_preview_rect_struct_type.blend",
  },
  bmesh_boolean: {
    reason: BOOLEAN_ORDER,
    cases: [
      "Cubecone_intersect_union",
      "Cubecones_intersect_union",
      "Cubecube_intersect_all",
      "Cubecube_intersect_cut",
      "Cubecube_intersect_difference",
      "Cubecube_intersect_intersect",
      "Cubecube_intersect_none",
      "Cubecube_intersect_select_none",
    ],
  },
  compositor_cpu_file_output: {
    reason: "Compares images with OpenImageIO's Python module, which isn't built",
    error: "No module named 'OpenImageIO'",
  },
  constraints: {
    reason: "Rounds differently: 1.07e-6 off where 1e-6 is allowed",
    cases: ["test_simple_parent"],
  },
  geo_node_geometry_set_grid_transform: {
    reason: NO_OPENVDB,
    error: "Evaluated geometry from modifier does not contain a mesh",
  },
  geo_node_list_closure_to_list: { reason: NO_OPENVDB, cases: ["closure_to_list"] },
  imbuf_py_api: {
    reason: "AVIF is off",
    cases: [
      "test_planes_roundtrip (file_type='AVIF', planes=24)",
      "test_planes_roundtrip (file_type='AVIF', planes=32)",
      "test_write_and_detect_all_types (type_id='AVIF')",
    ],
  },
  io_fbx_import: {
    reason: "FBX import is off",
    cases: /^test_import_fbx /,
    caseError: 'AttributeError: Calling operator "bpy.ops.wm.fbx_import" error, could not be found',
    error: "FAILED (errors=97)",
  },
  io_gltf_export: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  io_gltf_import: {
    reason: "The glTF add-on isn't bundled",
    cases: /^test_import_gltf /,
    caseError:
      'AttributeError: Calling operator "bpy.ops.import_scene.gltf" error, could not be found',
    error: "FAILED (errors=8)",
  },
  io_gltf_roundtrip: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  io_ply_import: {
    reason: "Colors keep the sign of a negative zero, which upstream's SSE code drops",
    cases: ["test_import_ply [float_formats_a]", "test_import_ply [float_formats_b]"],
  },
  modifiers: {
    reason: BOOLEAN_ORDER,
    cases: ["BooleandDiffBMeshCollection", "BooleandDiffBMeshObject", "CubeMaskFirst"],
  },
  script_bundled_modules: {
    reason: "Imports everything in Blender's own Python bundle, such as OpenUSD and Cython",
    error: "was not found",
  },
  script_http_downloader: { reason: NO_SEMAPHORES, error: MISSING_MULTIPROCESSING },
  script_load_addons: { reason: NO_SEMAPHORES, error: "assert mod_name in addons" },
  script_load_modules: { reason: NO_SEMAPHORES, error: "asset_downloader.py' not loaded in test" },
  script_pyapi_blf_buffer: {
    reason:
      "Two size-1 metrics also differ from the fixtures on desktop 5.2.6. The remaining comparisons need idiff",
    cases: /^test_buffer_/,
    caseError: {
      count: FONT_BUFFER_FAILURES,
      defaultError:
        "AssertionError: '' is not true : idiff not found, set IDIFF_BIN or install OpenImageIO",
      byName: {
        "__main__.TestCombiningWordWrap.test_buffer_font_size_1":
          "AssertionError: Tuples differ: (62, 39) != (61, 42)",
        "__main__.TestStressEdgeParams.test_buffer_font_size_1":
          "AssertionError: Tuples differ: (3, 2) != (3, 4)",
      },
    },
    error: `FAILED (failures=${FONT_BUFFER_FAILURES})`,
  },
  script_pyapi_blf_vfont: { reason: NO_CYCLES, error: 'enum "CYCLES" not found' },
  script_pyapi_bmesh: {
    reason: "Rounds differently: the total length is 8.4e-5 off where 5e-5 is allowed",
    cases: ["test_spin_screw_complex", "test_spin_screw_complex (do_dupli=False)"],
  },
  script_pyapi_doc_gen: {
    reason: "CPython's subprocess module refuses to start processes on WASI",
    cases: ["test_doc_gen_and_stubs [sphinx_stub_gen]"],
    error: "wasi does not support processes",
  },
  script_pyapi_prop_array: { reason: NO_NUMPY, error: NUMPY_IMPORT },
  sequencer_input_colorspace: {
    reason: "Reads movie files, and FFmpeg is off",
    cases: ["test_hlg", "test_p3", "test_pq"],
  },
}
