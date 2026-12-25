;; Lends an own handle to an async host import, then drops the handle either
;; while the call is pending or after its resolution has been delivered.
(component
  (import "test:lend/host" (instance $host
    (export "thing" (type $thing (sub resource)))
    (export "make" (func (result (own $thing))))
    (export "use-one" (func async (param "thing" (borrow $thing))))
    (export "use-list" (func async (param "things" (list (borrow $thing)))))
  ))
  (alias export $host "thing" (type $thing))

  (core module $memory (memory (export "memory") 1))
  (core instance $memory (instantiate $memory))
  (core func $make (canon lower (func $host "make")))
  (core func $use-one (canon lower (func $host "use-one") async))
  (core func $use-list (canon lower (func $host "use-list") async (memory (core memory $memory "memory"))))
  (core func $drop (canon resource.drop $thing))
  (core func $task-return (canon task.return))
  (core func $set-new (canon waitable-set.new))
  (core func $set-drop (canon waitable-set.drop))
  (core func $join (canon waitable.join))
  (core func $subtask-drop (canon subtask.drop))

  (core module $guest
    (import "memory" "memory" (memory 1))
    (import "host" "make" (func $make (result i32)))
    (import "host" "use-one" (func $use-one (param i32) (result i32)))
    (import "host" "use-list" (func $use-list (param i32 i32) (result i32)))
    (import "host" "drop" (func $drop (param i32)))
    (import "async" "task-return" (func $task-return))
    (import "async" "set-new" (func $set-new (result i32)))
    (import "async" "set-drop" (func $set-drop (param i32)))
    (import "async" "join" (func $join (param i32 i32)))
    (import "async" "subtask-drop" (func $subtask-drop (param i32)))

    (global $first (mut i32) (i32.const 0))
    (global $second (mut i32) (i32.const 0))
    (global $set (mut i32) (i32.const 0))

    (func $drop-things
      (call $drop (global.get $first))
      (call $drop (global.get $second)))

    (func (export "run") (param $use-list i32) (param $drop-early i32) (result i32)
      (local $status i32)
      (global.set $first (call $make))
      (global.set $second (call $make))
      (if (local.get $use-list)
        (then
          (i32.store (i32.const 16) (global.get $first))
          (i32.store (i32.const 20) (global.get $second))
          (local.set $status (call $use-list (i32.const 16) (i32.const 2))))
        (else
          (local.set $status (call $use-one (global.get $second)))))

      ;; Only the second thing is lent in both cases.
      (if (local.get $drop-early)
        (then (call $drop (global.get $second))))

      ;; RETURNED: the call never blocked, and its resolution is already delivered.
      (if (i32.eq (i32.and (local.get $status) (i32.const 15)) (i32.const 2))
        (then
          (call $drop-things)
          (call $task-return)
          (return (i32.const 0))))

      (global.set $set (call $set-new))
      (call $join (i32.shr_u (local.get $status) (i32.const 4)) (global.get $set))
      ;; WAIT on the set
      (i32.or (i32.const 2) (i32.shl (global.get $set) (i32.const 4))))

    (func (export "callback") (param $event i32) (param $subtask i32) (param $state i32) (result i32)
      ;; SUBTASK event, RETURNED state
      (if (i32.or
            (i32.ne (local.get $event) (i32.const 1))
            (i32.ne (local.get $state) (i32.const 2)))
        (then unreachable))
      (call $drop-things)
      (call $subtask-drop (local.get $subtask))
      (call $set-drop (global.get $set))
      (call $task-return)
      (i32.const 0)))

  (core instance $guest (instantiate $guest
    (with "memory" (instance $memory))
    (with "host" (instance
      (export "make" (func $make))
      (export "use-one" (func $use-one))
      (export "use-list" (func $use-list))
      (export "drop" (func $drop))))
    (with "async" (instance
      (export "task-return" (func $task-return))
      (export "set-new" (func $set-new))
      (export "set-drop" (func $set-drop))
      (export "join" (func $join))
      (export "subtask-drop" (func $subtask-drop))))))

  (func (export "run") async (param "use-list" bool) (param "drop-early" bool)
    (canon lift (core func $guest "run") async (callback (core func $guest "callback")))))
