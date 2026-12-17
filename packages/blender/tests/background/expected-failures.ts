import type { ExpectedFailure } from "./outcome.ts"

const NO_SEMAPHORES =
  "Python has no _multiprocessing: it needs named semaphores, which wasi-libc doesn't have yet. " +
  "The extensions add-on imports it, so that add-on can't register"
const BOOLEAN_ORDER =
  "The float boolean solver walks tables keyed by pointers, so the order of its result depends on " +
  "memory addresses. It does on the desktop too"
const NO_OPENVDB = "OpenVDB is off, so there are no volume grids"
const NO_CYCLES = "Cycles is off"

/** Upstream tests that fail here, by their CTest name. */
export const EXPECTED_FAILURES: Readonly<Record<string, ExpectedFailure>> = {
  bl_node_link_drag: { reason: NO_CYCLES, cases: ["test_cycles_shader_nodes"] },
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
  modifiers: {
    reason: BOOLEAN_ORDER,
    cases: ["BooleandDiffBMeshCollection", "BooleandDiffBMeshObject", "CubeMaskFirst"],
  },
  script_bundled_modules: {
    reason: "Imports everything in Blender's own Python bundle, such as OpenUSD and Cython",
    error: "No module named",
  },
  script_disk_file_hash_service_test: {
    reason: "Python has no _sqlite3 yet",
    error: "'_sqlite3' was not found",
  },
  script_http_downloader: { reason: NO_SEMAPHORES, error: "'_multiprocessing' was not found" },
  script_load_addons: { reason: NO_SEMAPHORES, error: "assert mod_name in addons" },
  script_load_modules: { reason: NO_SEMAPHORES, error: "asset_downloader.py' not loaded in test" },
  script_pyapi_blf_buffer: {
    reason: "Compares images with the idiff program, which Python can't start on WASI",
    cases: /^test_buffer_/,
    error: "FAILED (failures=80)",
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
  script_pyapi_mathutils: {
    reason: "wasi-libc's acosf(0) is one step below pi/2",
    cases: ["test_orthogonal"],
  },
  script_pyapi_prop_array: { reason: "NumPy isn't bundled", error: "No module named 'numpy'" },
}
