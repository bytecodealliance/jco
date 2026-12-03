(component
  (core module $state
    (global $count (mut i32) (i32.const 0))
    (func (export "increment") (result i32)
      (global.set $count (i32.add (global.get $count) (i32.const 1)))
      (global.get $count)))
  (core instance $state-instance (instantiate $state))

  (core module $client
    (import "state" "increment" (func $increment (result i32)))
    (func $start (drop (call $increment)))
    (start $start)
    (func (export "read") (result i32) (call $increment))
    (func (export "fail") (result i32) unreachable))
  (core instance $client-instance (instantiate $client
    (with "state" (instance $state-instance))))
  (func (export "next") (result s32) (canon lift (core func $client-instance "read")))
  (func (export "fail") (result s32) (canon lift (core func $client-instance "fail"))))
