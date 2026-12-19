;; A bounded, threaded command with no fork imports.
(module
  (import "env" "memory" (memory 2 512 shared))
  (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
  (export "memory" (memory 0))
  (func (export "_start")
    (drop (call $spawn (i32.const 0))))
  (func (export "wasi_thread_start") (param i32 i32)
    (i32.atomic.store (local.get 1) (local.get 0))))
