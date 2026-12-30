;; Minimal two-root command with the wasi-sdk shared-data initializer and TLS prefix.
(module
  (import "env" "memory" (memory 2 4096 shared))
  (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (import "runtime_proc" "fork_resume" (func $resume (result i32)))
  (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
  (global $sp (mut i32) (i32.const 65536))
  (global $tls (mut i32) (i32.const 0))
  (data $data "\01\00\00\00")
  (export "memory" (memory 0))
  (start $init)
  (func $init
    (block $ready
      (block $wait
        (block $initialize
          (br_table $initialize $wait $ready
            (i32.atomic.rmw.cmpxchg (i32.const 65540) (i32.const 0) (i32.const 1))))
        (memory.init $data (i32.const 65536) (i32.const 0) (i32.const 4))
        (i32.atomic.store (i32.const 65540) (i32.const 2))
        (drop (memory.atomic.notify (i32.const 65540) (i32.const -1)))
        (br $ready))
      (drop (memory.atomic.wait32 (i32.const 65540) (i32.const 1) (i64.const -1))))
    (data.drop $data))
  ;; Keep both writes observable through optimization.
  (func (export "stacks") (result i32) (i32.add (global.get $sp) (global.get $tls)))
  (func $_start (export "_start")
    (drop (call $suspend (call $reserve) (i32.load (i32.const 65536))))
    (drop (call $spawn (call $resume))))
  (func (export "wasi_thread_start") (param i32 i32)
    (global.set $sp (i32.load (local.get 1)))
    (global.set $tls (i32.load offset=4 (local.get 1)))
    (drop (call $suspend (local.get 0) (local.get 1)))))
