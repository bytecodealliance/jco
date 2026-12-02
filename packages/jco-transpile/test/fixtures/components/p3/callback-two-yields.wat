(component
  (core func $done (canon task.return (result u32)))
  (core module $m
    (import "" "done" (func $done (param i32)))
    (global $calls (mut i32) (i32.const 0))
    (func (export "run") (result i32) i32.const 1)
    (func (export "resume") (param i32 i32 i32) (result i32)
      (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
      (if (result i32) (i32.eq (global.get $calls) (i32.const 1))
        (then (i32.const 1))
        (else (call $done (global.get $calls)) (i32.const 0)))))
  (core instance $i (instantiate $m (with "" (instance (export "done" (func $done))))))
  (func (export "run") async (result u32)
    (canon lift (core func $i "run") async (callback (core func $i "resume")))))
