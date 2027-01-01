;; Lends a handle that is itself a borrow to an async call of another guest,
;; which lends it on to a host import and so stays pending.
(component
  (import "test:borrow-lend/host" (instance $host
    (export "thing" (type $thing (sub resource)))
    (export "use" (func async (param "thing" (borrow $thing))))))
  (alias export $host "thing" (type $thing))

  (component $callee
    (import "thing" (type $thing (sub resource)))
    (import "use" (func $use async (param "thing" (borrow $thing))))
    (core func $call (canon lower (func $use) async))

    (core func $drop (canon resource.drop $thing))
    (core func $task-return (canon task.return))
    (core func $set-new (canon waitable-set.new))
    (core func $join (canon waitable.join))
    (core func $subtask-drop (canon subtask.drop))
    (core module $m
      (import "" "call" (func $call (param i32) (result i32)))
      (import "" "drop" (func $drop (param i32)))
      (import "" "task-return" (func $task-return))
      (import "" "set-new" (func $set-new (result i32)))
      (import "" "join" (func $join (param i32 i32)))
      (import "" "subtask-drop" (func $subtask-drop (param i32)))
      (global $thing (mut i32) (i32.const 0))

      ;; Lends the borrowed handle to an async call, and drops it early on request.
      (func (export "run") (param $handle i32) (param $drop-early i32) (result i32)
        (local $status i32) (local $set i32)
        (global.set $thing (local.get $handle))
        (local.set $status (call $call (local.get $handle)))
        ;; The call must be pending: STARTED
        (if (i32.ne (i32.and (local.get $status) (i32.const 15)) (i32.const 1))
          (then unreachable))
        (if (local.get $drop-early)
          (then (call $drop (local.get $handle))))
        (local.set $set (call $set-new))
        (call $join (i32.shr_u (local.get $status) (i32.const 4)) (local.get $set))
        ;; WAIT on the set
        (i32.or (i32.const 2) (i32.shl (local.get $set) (i32.const 4))))

      (func (export "callback") (param $event i32) (param $subtask i32) (param $state i32) (result i32)
        ;; RETURNED: the lend is over, so the handle can be dropped.
        (if (i32.ne (local.get $state) (i32.const 2)) (then unreachable))
        (call $subtask-drop (local.get $subtask))
        (call $drop (global.get $thing))
        (call $task-return)
        (i32.const 0)))
    (core instance $i (instantiate $m (with "" (instance
      (export "call" (func $call))
      (export "drop" (func $drop))
      (export "task-return" (func $task-return))
      (export "set-new" (func $set-new))
      (export "join" (func $join))
      (export "subtask-drop" (func $subtask-drop))))))
    (func (export "run") async (param "thing" (borrow $thing)) (param "drop-early" bool)
      (canon lift (core func $i "run") async (callback (core func $i "callback")))))
  (instance $callee (instantiate $callee
    (with "thing" (type $thing))
    (with "use" (func $host "use"))))

  ;; The callee drops its own borrow only after the host call.
  (core func $callee-run (canon lower (func $callee "run") async))
  (core module $adapter
    (import "" "run" (func $run (param i32 i32) (result i32)))
    (func (export "call") (param i32) (result i32)
      (call $run (local.get 0) (i32.const 0))))
  (core instance $adapter (instantiate $adapter
    (with "" (instance (export "run" (func $callee-run))))))
  (alias core export $adapter "call" (core func $call))

  (core func $drop (canon resource.drop $thing))
  (core func $task-return (canon task.return))
  (core func $set-new (canon waitable-set.new))
  (core func $join (canon waitable.join))
  (core func $subtask-drop (canon subtask.drop))
  (core module $m
    (import "" "call" (func $call (param i32) (result i32)))
    (import "" "drop" (func $drop (param i32)))
    (import "" "task-return" (func $task-return))
    (import "" "set-new" (func $set-new (result i32)))
    (import "" "join" (func $join (param i32 i32)))
    (import "" "subtask-drop" (func $subtask-drop (param i32)))
    (global $thing (mut i32) (i32.const 0))

    ;; Lends the borrowed handle to an async call, and drops it early on request.
    (func (export "run") (param $handle i32) (param $drop-early i32) (result i32)
      (local $status i32) (local $set i32)
      (global.set $thing (local.get $handle))
      (local.set $status (call $call (local.get $handle)))
      ;; The call must be pending: STARTED
      (if (i32.ne (i32.and (local.get $status) (i32.const 15)) (i32.const 1))
        (then unreachable))
      (if (local.get $drop-early)
        (then (call $drop (local.get $handle))))
      (local.set $set (call $set-new))
      (call $join (i32.shr_u (local.get $status) (i32.const 4)) (local.get $set))
      ;; WAIT on the set
      (i32.or (i32.const 2) (i32.shl (local.get $set) (i32.const 4))))

    (func (export "callback") (param $event i32) (param $subtask i32) (param $state i32) (result i32)
      ;; RETURNED: the lend is over, so the handle can be dropped.
      (if (i32.ne (local.get $state) (i32.const 2)) (then unreachable))
      (call $subtask-drop (local.get $subtask))
      (call $drop (global.get $thing))
      (call $task-return)
      (i32.const 0)))
  (core instance $i (instantiate $m (with "" (instance
    (export "call" (func $call))
    (export "drop" (func $drop))
    (export "task-return" (func $task-return))
    (export "set-new" (func $set-new))
    (export "join" (func $join))
    (export "subtask-drop" (func $subtask-drop))))))
  (func (export "run") async (param "thing" (borrow $thing)) (param "drop-early" bool)
    (canon lift (core func $i "run") async (callback (core func $i "callback")))))
