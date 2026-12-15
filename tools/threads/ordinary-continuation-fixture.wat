;; Minimal ordinary wasm32-wasip1 continuation-fork command fixture for release pipeline tests.
(module
  (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (import "runtime_proc" "fork_resume" (func $resume (result i32)))
  (memory (export "memory") 2 4096)
  (func (export "_start")
    (drop (call $suspend (call $reserve) (call $resume)))))
