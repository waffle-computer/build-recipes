;; Minimal ordinary wasm32-wasip1 continuation-fork command fixture for release pipeline tests.
(module
  (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (import "runtime_proc" "fork_resume" (func $resume (result i32)))
  ;; A fork saves the stack pointer, as in every C program. The export keeps it through optimization.
  (global $sp (mut i32) (i32.const 65536))
  (memory (export "memory") 2 4096)
  (func (export "stack") (param i32) (result i32) (global.set $sp (local.get 0)) (global.get $sp))
  (func $_start (export "_start")
    (drop (call $suspend (call $reserve) (call $resume)))))
