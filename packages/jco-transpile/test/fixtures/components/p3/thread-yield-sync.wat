(component
  (core func $yield (canon thread.yield))
  (core module $m
    (import "" "yield" (func $yield (result i32)))
    (memory (export "memory") 1)
    (table 2 funcref)
    (elem (i32.const 0) $noop $yield)
    (func $noop (result i32) i32.const 0)

    ;; Like a C binding, reuse one list descriptor for every call. Only
    ;; the second table entry actually yields.
    (func (export "fill") (param $byte i32) (param $should-yield i32) (result i32)
      (local $ptr i32)
      (if (call_indirect (result i32) (local.get $should-yield)) (then unreachable))
      (local.set $ptr (i32.add (i32.const 8) (local.get $byte)))
      (i32.store8 (local.get $ptr) (local.get $byte))
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (i32.const 1))
      (i32.const 0))
    (func (export "post") (param i32)
      ;; A second post-return on the same list traps.
      (if (i32.eqz (i32.load (local.get 0))) (then unreachable))
      (i32.store (local.get 0) (i32.const 0))))
  (core instance $i (instantiate $m (with "" (instance (export "yield" (func $yield))))))
  (type $fill (func (param "byte" u8) (param "should-yield" bool) (result (list u8))))
  (func (export "fill") (type $fill)
    (canon lift (core func $i "fill") (memory (core memory $i "memory"))
      (post-return (core func $i "post"))))
  (func (export "other") (type $fill)
    (canon lift (core func $i "fill") (memory (core memory $i "memory"))
      (post-return (core func $i "post"))))
  (func (export "sync") (type $fill)
    (canon lift (core func $i "fill") (memory (core memory $i "memory"))
      (post-return (core func $i "post")))))
