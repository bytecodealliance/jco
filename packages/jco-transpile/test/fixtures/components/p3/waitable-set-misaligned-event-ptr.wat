;; `waitable-set.wait` and `waitable-set.poll` trap unless the event result
;; pointer is 4-byte aligned (Canonical ABI `unpack_event`). Each export makes a
;; set whose only member already has a pending STREAM_READ event, so neither
;; built-in blocks, then waits or polls with the given result pointer.
(component
  (type $stream-u8 (stream u8))

  (core module $libc (memory (export "mem") 1))
  (core instance $libc (instantiate $libc))

  (core func $stream-new (canon stream.new $stream-u8))
  (core func $stream-read (canon stream.read $stream-u8 async (memory (core memory $libc "mem"))))
  (core func $stream-write (canon stream.write $stream-u8 async (memory (core memory $libc "mem"))))
  (core func $wset-new (canon waitable-set.new))
  (core func $join (canon waitable.join))
  (core func $wset-wait (canon waitable-set.wait (memory (core memory $libc "mem"))))
  (core func $wset-poll (canon waitable-set.poll (memory (core memory $libc "mem"))))
  (core func $task-return (canon task.return (result u32)))

  (core module $m
    (import "libc" "mem" (memory 1))
    (import "" "stream.new" (func $stream-new (result i64)))
    (import "" "stream.read" (func $stream-read (param i32 i32 i32) (result i32)))
    (import "" "stream.write" (func $stream-write (param i32 i32 i32) (result i32)))
    (import "" "waitable-set.new" (func $wset-new (result i32)))
    (import "" "waitable.join" (func $join (param i32 i32)))
    (import "" "waitable-set.wait" (func $wset-wait (param i32 i32) (result i32)))
    (import "" "waitable-set.poll" (func $wset-poll (param i32 i32) (result i32)))
    (import "" "task.return" (func $task-return (param i32)))

    ;; Returns a waitable set holding a readable stream end whose read has
    ;; completed but whose STREAM_READ event has not been delivered yet.
    (func $ready-set (result i32)
      (local $ends i64) (local $r i32) (local $set i32)
      (local.set $ends (call $stream-new))
      (local.set $r (i32.wrap_i64 (local.get $ends)))
      ;; BLOCKED
      (drop (call $stream-read (local.get $r) (i32.const 0) (i32.const 1)))
      ;; completes the read
      (drop (call $stream-write
        (i32.wrap_i64 (i64.shr_u (local.get $ends) (i64.const 32)))
        (i32.const 16) (i32.const 1)))
      (local.set $set (call $wset-new))
      (call $join (local.get $r) (local.get $set))
      (local.get $set))

    (func (export "wait") (param $ptr i32) (result i32)
      (call $task-return (call $wset-wait (call $ready-set) (local.get $ptr)))
      (i32.const 0))

    (func (export "poll") (param $ptr i32) (result i32)
      (call $task-return (call $wset-poll (call $ready-set) (local.get $ptr)))
      (i32.const 0))

    (func (export "callback") (param i32 i32 i32) (result i32)
      (i32.const 0))
  )

  (core instance $i
    (instantiate $m
      (with "libc" (instance $libc))
      (with "" (instance
        (export "stream.new" (func $stream-new))
        (export "stream.read" (func $stream-read))
        (export "stream.write" (func $stream-write))
        (export "waitable-set.new" (func $wset-new))
        (export "waitable.join" (func $join))
        (export "waitable-set.wait" (func $wset-wait))
        (export "waitable-set.poll" (func $wset-poll))
        (export "task.return" (func $task-return))
      ))
    )
  )

  (func (export "wait") async (param "ptr" u32) (result u32)
    (canon lift (core func $i "wait") async (callback (core func $i "callback"))
      (memory (core memory $libc "mem"))))
  (func (export "poll") async (param "ptr" u32) (result u32)
    (canon lift (core func $i "poll") async (callback (core func $i "callback"))
      (memory (core memory $libc "mem"))))
)
