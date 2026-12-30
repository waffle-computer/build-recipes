/**
 * Two functions that can be on the stack in a fork, so that a list can split them. They differ, because the optimizer
 * makes one of two that are the same.
 */
export const TWO_FORKING_FUNCTIONS = `(module
  (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (import "runtime_proc" "fork_resume" (func $resume (result i32)))
  (global $sp (mut i32) (i32.const 65536))
  (memory (export "memory") 2 4096)
  (func (export "stack") (param i32) (result i32) (global.set $sp (local.get 0)) (global.get $sp))
  (func $rare (export "rare") (global.set $sp (call $suspend (call $reserve) (call $resume))))
  (func $_start (export "_start") (drop (call $suspend (call $reserve) (call $resume)))))`
